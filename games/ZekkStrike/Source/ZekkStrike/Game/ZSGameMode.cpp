#include "Game/ZSGameMode.h"
#include "ZekkStrike.h"
#include "Game/ZSGameState.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerController.h"
#include "Player/ZSPlayerState.h"
#include "AI/ZSBotController.h"
#include "UI/ZSHUD.h"
#include "Core/ZSGameInstance.h"
#include "Weapons/ZSWeaponData.h"
#include "Kismet/GameplayStatics.h"
#include "Engine/World.h"
#include "TimerManager.h"

namespace
{
	const TCHAR* BotNames[] = {
		TEXT("Pickle"), TEXT("Noodle"), TEXT("Gizmo"), TEXT("Biscuit"), TEXT("Rocket"), TEXT("Waffles"), TEXT("Mango"),
		TEXT("Pixel"), TEXT("Turbo"), TEXT("Sprocket"), TEXT("Nugget"), TEXT("Bolt"), TEXT("Maverick"), TEXT("Jinx"),
		TEXT("Taco"), TEXT("Ziggy"), TEXT("Comet"), TEXT("Rascal"), TEXT("Domino"), TEXT("Echo"), TEXT("Fizz"),
		TEXT("Gumball"), TEXT("Havoc"), TEXT("Pepper") };
}

AZSGameMode::AZSGameMode()
{
	DefaultPawnClass = AZSCharacter::StaticClass();
	PlayerControllerClass = AZSPlayerController::StaticClass();
	PlayerStateClass = AZSPlayerState::StaticClass();
	GameStateClass = AZSGameState::StaticClass();
	HUDClass = AZSHUD::StaticClass();
	bStartPlayersAsSpectators = false;
	bDelayedStart = false;
	bUseSeamlessTravel = false;
	PrimaryActorTick.bCanEverTick = true;
	MinRespawnDelay = 0.f;
}

void AZSGameMode::InitGame(const FString& MapName, const FString& Options, FString& ErrorMessage)
{
	Super::InitGame(MapName, Options, ErrorMessage);
	MapSeed = UGameplayStatics::GetIntOption(Options, TEXT("seed"), 0);
	if (MapSeed == 0)
	{
		MapSeed = FMath::RandRange(1, 999999);
	}
	MapSize = static_cast<EZSMapSize>(FMath::Clamp(UGameplayStatics::GetIntOption(Options, TEXT("size"), 1), 0, 2));
	LobbySize = FMath::Clamp(UGameplayStatics::GetIntOption(Options, TEXT("lobby"), ZS::DefaultLobbySize(ModeType)), 2, 24);
	BotDifficulty = FMath::Clamp(UGameplayStatics::GetIntOption(Options, TEXT("diff"), 1), 0, 2);
	if (ModeType == EZSMode::Duos)
	{
		LobbySize = FMath::Max(4, LobbySize + (LobbySize & 1));
		NumTeams = LobbySize / 2;
		TeamSize = 2;
	}
	SpawnRng.Initialize(MapSeed * 13 + 7);
	UE_LOG(LogZekk, Log, TEXT("Match: %s seed=%d size=%s lobby=%d bots=%s"), *ZS::ModeName(ModeType), MapSeed,
		*ZS::MapSizeName(MapSize), LobbySize, *ZS::DifficultyName(BotDifficulty));
}

void AZSGameMode::InitGameState()
{
	Super::InitGameState();
	if (AZSGameState* GS = GetZSGameState())
	{
		GS->Mode = ModeType;
		GS->NumTeams = NumTeams;
		GS->TeamScores.Init(0, FMath::Max(NumTeams, 0));
		GS->ScoreLimit = ScoreLimit;
		GS->TimeRemaining = TimeLimit;
		GS->WinningTeam = -2;
	}
}

AZSGameState* AZSGameMode::GetZSGameState() const
{
	return GetGameState<AZSGameState>();
}

int32 AZSGameMode::GetTeamOf(const AController* Controller)
{
	const AZSPlayerState* PS = Controller ? Controller->GetPlayerState<AZSPlayerState>() : nullptr;
	return PS ? PS->Team : ZS_NO_TEAM;
}

TArray<AController*> AZSGameMode::GetAllControllers() const
{
	TArray<AController*> Out;
	for (FConstControllerIterator It = GetWorld()->GetControllerIterator(); It; ++It)
	{
		AController* C = It->Get();
		if (C && C->PlayerState && !C->PlayerState->IsOnlyASpectator())
		{
			Out.Add(C);
		}
	}
	return Out;
}

void AZSGameMode::StartPlay()
{
	FActorSpawnParameters Params;
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	Map = GetWorld()->SpawnActor<AZSMapGenerator>(AZSMapGenerator::StaticClass(), FTransform::Identity, Params);
	FZSMapParams MapParams;
	MapParams.Seed = MapSeed;
	MapParams.Size = MapSize;
	MapParams.Mode = ModeType;
	Map->ServerGenerate(MapParams);

	SetupObjectives();
	Super::StartPlay();
	BalanceBots();
}

void AZSGameMode::HandleMatchHasStarted()
{
	MatchStartTime = GetWorld()->GetTimeSeconds();
	Super::HandleMatchHasStarted();
	for (AZSBotController* Bot : Bots)
	{
		if (Bot && !Bot->GetPawn())
		{
			RestartPlayer(Bot);
		}
	}
	Announce(EZSAnnounce::MatchStart, ZS_NO_TEAM, FString::Printf(TEXT("%s  -  %s"), *ZS::ModeName(ModeType), Map ? *Map->GetMapName() : TEXT("")));
}

// ---------------------------------------------------------------------------------- players & teams

int32 AZSGameMode::CountHumans() const
{
	int32 Count = 0;
	for (FConstPlayerControllerIterator It = GetWorld()->GetPlayerControllerIterator(); It; ++It)
	{
		if (It->Get() && It->Get()->PlayerState)
		{
			++Count;
		}
	}
	return Count;
}

int32 AZSGameMode::PickTeamForNewPlayer() const
{
	if (NumTeams <= 0)
	{
		return ZS_NO_TEAM;
	}
	TArray<int32> Counts;
	Counts.Init(0, NumTeams);
	for (AController* C : GetAllControllers())
	{
		const int32 Team = GetTeamOf(C);
		if (Counts.IsValidIndex(Team))
		{
			++Counts[Team];
		}
	}
	int32 Best = 0;
	for (int32 Team = 1; Team < NumTeams; ++Team)
	{
		if (Counts[Team] < Counts[Best])
		{
			Best = Team;
		}
	}
	return Best;
}

int32 AZSGameMode::PickTeamForHuman(APlayerController* Joining) const
{
	if (NumTeams <= 0)
	{
		return ZS_NO_TEAM;
	}
	TArray<int32> Humans, Total;
	Humans.Init(0, NumTeams);
	Total.Init(0, NumTeams);
	for (AController* C : GetAllControllers())
	{
		if (C == Joining)
		{
			continue;
		}
		const int32 Team = GetTeamOf(C);
		if (!Total.IsValidIndex(Team))
		{
			continue;
		}
		++Total[Team];
		if (C->IsPlayerController())
		{
			++Humans[Team];
		}
	}
	// Duos: pair a lone human with the next human who joins.
	if (TeamSize == 2)
	{
		for (int32 Team = 0; Team < NumTeams; ++Team)
		{
			if (Humans[Team] == 1)
			{
				return Team;
			}
		}
	}
	int32 Best = 0;
	for (int32 Team = 1; Team < NumTeams; ++Team)
	{
		const int32 BotsHere = Total[Team] - Humans[Team];
		const int32 BestBots = Total[Best] - Humans[Best];
		if (Humans[Team] < Humans[Best] || (Humans[Team] == Humans[Best] && (Total[Team] < Total[Best] || (Total[Team] == Total[Best] && BotsHere > BestBots))))
		{
			Best = Team;
		}
	}
	return Best;
}

void AZSGameMode::PostLogin(APlayerController* NewPlayer)
{
	if (AZSPlayerState* PS = NewPlayer ? NewPlayer->GetPlayerState<AZSPlayerState>() : nullptr)
	{
		PS->Team = PickTeamForHuman(NewPlayer);
		// Make room by retiring a bot, preferably from the team being joined.
		if (CountHumans() + Bots.Num() > LobbySize && Bots.Num() > 0)
		{
			AZSBotController* Victim = nullptr;
			for (AZSBotController* Bot : Bots)
			{
				if (Bot && GetTeamOf(Bot) == PS->Team)
				{
					Victim = Bot;
					break;
				}
			}
			RemoveBot(Victim ? Victim : Bots.Last().Get());
		}
		if (NewPlayer->IsLocalController())
		{
			if (AZSGameState* GS = GetZSGameState())
			{
				GS->HostName = PS->GetPlayerName();
			}
		}
	}
	Super::PostLogin(NewPlayer);
}

void AZSGameMode::Logout(AController* Exiting)
{
	RespawnQueue.Remove(Exiting);
	if (AZSBotController* Bot = Cast<AZSBotController>(Exiting))
	{
		Bots.Remove(Bot);
	}
	Super::Logout(Exiting);
	if (Exiting && Exiting->IsPlayerController())
	{
		GetWorldTimerManager().SetTimerForNextTick(this, &AZSGameMode::BalanceBots);
	}
}

AZSBotController* AZSGameMode::AddBot(int32 Team)
{
	FActorSpawnParameters Params;
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	AZSBotController* Bot = GetWorld()->SpawnActor<AZSBotController>(AZSBotController::StaticClass(), FTransform::Identity, Params);
	if (!Bot)
	{
		return nullptr;
	}
	if (AZSPlayerState* PS = Bot->GetPlayerState<AZSPlayerState>())
	{
		PS->bIsBotPlayer = true;
		PS->Team = Team;
		PS->SetPlayerName(FString(BotNames[BotNameIndex % UE_ARRAY_COUNT(BotNames)]) + (BotNameIndex >= static_cast<int32>(UE_ARRAY_COUNT(BotNames)) ? TEXT("2") : TEXT("")));
		++BotNameIndex;
	}
	FRandomStream LoadoutRng(SpawnRng.RandRange(1, 1 << 30));
	Bot->InitBot(BotDifficulty, ZSWeaponDB::RandomLoadout(LoadoutRng));
	Bots.Add(Bot);
	if (IsMatchInProgress() && Map && Map->IsGenerated())
	{
		RestartPlayer(Bot);
	}
	return Bot;
}

void AZSGameMode::RemoveBot(AZSBotController* Bot)
{
	if (!Bot)
	{
		return;
	}
	Bots.Remove(Bot);
	RespawnQueue.Remove(Bot);
	if (APawn* Pawn = Bot->GetPawn())
	{
		Pawn->Destroy();
	}
	Bot->Destroy();
}

void AZSGameMode::BalanceBots()
{
	const AZSGameState* GS = GetZSGameState();
	if (GS && GS->IsMatchOver())
	{
		return;
	}
	const int32 Wanted = FMath::Max(0, LobbySize - CountHumans());
	while (Bots.Num() > Wanted)
	{
		RemoveBot(Bots.Last());
	}
	while (Bots.Num() < Wanted)
	{
		if (!AddBot(PickTeamForNewPlayer()))
		{
			break;
		}
	}
}

// ---------------------------------------------------------------------------------- spawning

bool AZSGameMode::PlayerCanRestart_Implementation(APlayerController* Player)
{
	return Super::PlayerCanRestart_Implementation(Player) && Map && Map->IsGenerated();
}

void AZSGameMode::RestartPlayer(AController* NewPlayer)
{
	if (!NewPlayer || !IsValid(NewPlayer) || !Map || !Map->IsGenerated())
	{
		return;
	}
	const AZSGameState* GS = GetZSGameState();
	if (GS && GS->IsMatchOver())
	{
		return;
	}
	RespawnQueue.Remove(NewPlayer);
	if (NewPlayer->GetPawn())
	{
		return;
	}
	RestartPlayerAtTransform(NewPlayer, PickSpawn(NewPlayer));
}

void AZSGameMode::SetPlayerDefaults(APawn* PlayerPawn)
{
	Super::SetPlayerDefaults(PlayerPawn);
	AZSCharacter* Character = Cast<AZSCharacter>(PlayerPawn);
	if (!Character)
	{
		return;
	}
	if (const AZSPlayerController* PC = Cast<AZSPlayerController>(PlayerPawn->GetController()))
	{
		Character->EquipLoadout(PC->GetLoadoutForSpawn());
	}
	else if (const AZSBotController* Bot = Cast<AZSBotController>(PlayerPawn->GetController()))
	{
		Character->EquipLoadout(Bot->GetLoadout());
	}
	else
	{
		Character->EquipLoadout(ZSWeaponDB::DefaultLoadout(0));
	}
}

FTransform AZSGameMode::PickSpawn(AController* Controller)
{
	const TArray<FZSSpawnPoint>& Spawns = Map->GetSpawns();
	const int32 End = GetSpawnEnd(Controller);
	const int32 Team = GetTeamOf(Controller);
	const AZSGameState* GS = GetZSGameState();
	const bool bTeams = GS && GS->IsTeamMode();

	TArray<FVector> Enemies, Friends, Everyone;
	for (AController* C : GetAllControllers())
	{
		const AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (!Character || !Character->IsAlive() || C == Controller)
		{
			continue;
		}
		Everyone.Add(Character->GetActorLocation());
		if (bTeams && GetTeamOf(C) == Team)
		{
			Friends.Add(Character->GetActorLocation());
		}
		else
		{
			Enemies.Add(Character->GetActorLocation());
		}
	}

	struct FCandidate
	{
		int32 Index;
		float Score;
	};
	TArray<FCandidate> Candidates;
	for (int32 Index = 0; Index < Spawns.Num(); ++Index)
	{
		const FZSSpawnPoint& Spawn = Spawns[Index];
		if (End >= 0 ? Spawn.Team != End : Spawn.Team >= 0)
		{
			continue;
		}
		bool bOccupied = false;
		for (const FVector& P : Everyone)
		{
			if (FVector::DistSquared2D(P, Spawn.Location) < FMath::Square(200.f))
			{
				bOccupied = true;
				break;
			}
		}
		if (bOccupied)
		{
			continue;
		}
		float Score = SpawnRng.FRandRange(0.f, 1500.f);
		if (End < 0)
		{
			float NearestEnemy = 9000.f;
			for (const FVector& P : Enemies)
			{
				NearestEnemy = FMath::Min(NearestEnemy, static_cast<float>(FVector::Dist(P, Spawn.Location)));
			}
			Score += NearestEnemy;
			if (NearestEnemy < 2000.f)
			{
				Score -= 6000.f;
			}
			if (bTeams && Friends.Num() > 0)
			{
				float NearestFriend = 1e9f;
				for (const FVector& P : Friends)
				{
					NearestFriend = FMath::Min(NearestFriend, static_cast<float>(FVector::Dist(P, Spawn.Location)));
				}
				if (NearestFriend > 600.f && NearestFriend < 6000.f)
				{
					Score += 2500.f;
				}
			}
		}
		Candidates.Add({ Index, Score });
	}
	if (Candidates.Num() == 0)
	{
		// Every spawn is taken: fall back to any spawn, or a random open spot.
		if (Spawns.Num() > 0)
		{
			const FZSSpawnPoint& Spawn = Spawns[SpawnRng.RandRange(0, Spawns.Num() - 1)];
			return FTransform(FRotator(0.f, Spawn.Yaw, 0.f), Spawn.Location);
		}
		return FTransform(Map->RandomOpenPoint(SpawnRng) + FVector(0.f, 0.f, 110.f));
	}
	Candidates.Sort([](const FCandidate& A, const FCandidate& B) { return A.Score > B.Score; });

	// Line-of-sight check only on the best few: never spawn in an enemy's view.
	const int32 Checks = FMath::Min(8, Candidates.Num());
	for (int32 Rank = 0; Rank < Checks; ++Rank)
	{
		const FZSSpawnPoint& Spawn = Spawns[Candidates[Rank].Index];
		bool bSeen = false;
		if (End < 0)
		{
			for (const FVector& P : Enemies)
			{
				if (FVector::DistSquared(P, Spawn.Location) > FMath::Square(7000.f))
				{
					continue;
				}
				FCollisionQueryParams Query(SCENE_QUERY_STAT(ZSSpawnLOS), false);
				if (!GetWorld()->LineTraceTestByChannel(P + FVector(0.f, 0.f, 60.f), Spawn.Location + FVector(0.f, 0.f, 60.f), ECC_Visibility, Query))
				{
					bSeen = true;
					break;
				}
			}
		}
		if (!bSeen)
		{
			return FTransform(FRotator(0.f, Spawn.Yaw, 0.f), Spawn.Location);
		}
	}
	const FZSSpawnPoint& Spawn = Spawns[Candidates[0].Index];
	return FTransform(FRotator(0.f, Spawn.Yaw, 0.f), Spawn.Location);
}

void AZSGameMode::ScheduleRespawn(AController* Controller, float Delay)
{
	if (Controller)
	{
		RespawnQueue.Add(Controller, GetWorld()->GetTimeSeconds() + Delay);
	}
}

// ---------------------------------------------------------------------------------- damage & scoring

bool AZSGameMode::CanDamage(AController* InstigatorController, AZSCharacter* Victim) const
{
	if (!Victim)
	{
		return false;
	}
	const AZSGameState* GS = GetZSGameState();
	if (GS && GS->IsGameplayFrozen())
	{
		return false;
	}
	if (!InstigatorController || InstigatorController->GetPawn() == Victim || InstigatorController == Victim->GetController())
	{
		return true;
	}
	if (NumTeams > 0)
	{
		const int32 A = GetTeamOf(InstigatorController);
		if (A != ZS_NO_TEAM && A == Victim->GetTeam())
		{
			return false; // no friendly fire
		}
	}
	return true;
}

void AZSGameMode::AwardScore(AController* Controller, int32 Points, const FString& Reason)
{
	if (!Controller)
	{
		return;
	}
	if (AZSPlayerState* PS = Controller->GetPlayerState<AZSPlayerState>())
	{
		PS->AddScore(Points);
	}
	if (AZSPlayerController* PC = Cast<AZSPlayerController>(Controller))
	{
		PC->ClientScorePopup(Reason, Points);
	}
}

void AZSGameMode::Announce(EZSAnnounce Type, int32 Team, const FString& Text)
{
	if (AZSGameState* GS = GetZSGameState())
	{
		GS->MulticastAnnounce(Type, Team, Text);
	}
}

void AZSGameMode::OnCharacterKilled(AZSCharacter* Victim, AController* Killer, const FString& WeaponName, bool bHeadshot, const TArray<AController*>& Assisters)
{
	AZSGameState* GS = GetZSGameState();
	AController* VictimController = Victim ? Victim->GetController() : nullptr;
	AZSPlayerState* VPS = Victim ? Victim->GetZSPlayerState() : nullptr;
	AZSPlayerState* KPS = Killer ? Killer->GetPlayerState<AZSPlayerState>() : nullptr;
	const bool bSuicide = !Killer || Killer == VictimController;
	const bool bTeamKill = !bSuicide && NumTeams > 0 && KPS && VPS && KPS->Team == VPS->Team;
	const int32 VictimStreak = VPS ? VPS->Streak : 0;
	const float Now = GetWorld()->GetTimeSeconds();

	if (VPS)
	{
		++VPS->Deaths;
		VPS->Streak = 0;
	}

	if (!bSuicide && !bTeamKill && KPS)
	{
		++KPS->Kills;
		++KPS->Streak;
		AwardScore(Killer, 100, TEXT("Kill"));
		if (bHeadshot)
		{
			AwardScore(Killer, 50, TEXT("Headshot"));
		}
		if (!bFirstBlood)
		{
			bFirstBlood = true;
			AwardScore(Killer, 100, TEXT("First Blood"));
		}
		if (const TWeakObjectPtr<AController>* Nemesis = LastKilledBy.Find(Killer); Nemesis && Nemesis->Get() == VictimController && VictimController)
		{
			AwardScore(Killer, 50, TEXT("Revenge"));
		}
		if (VictimStreak >= 5)
		{
			AwardScore(Killer, 75, TEXT("Buzzkill"));
		}
		if (const APawn* KillerPawn = Killer->GetPawn())
		{
			if (Victim && FVector::Dist(KillerPawn->GetActorLocation(), Victim->GetActorLocation()) > 4000.f)
			{
				AwardScore(Killer, 50, TEXT("Longshot"));
			}
		}
		TPair<float, int32>& Multi = MultiKill.FindOrAdd(Killer, TPair<float, int32>(0.f, 0));
		Multi.Value = (Now - Multi.Key < 4.f) ? Multi.Value + 1 : 1;
		Multi.Key = Now;
		if (Multi.Value >= 2)
		{
			static const TCHAR* Names[] = { TEXT("Double Kill"), TEXT("Triple Kill"), TEXT("Fury Kill"), TEXT("Frenzy Kill"), TEXT("Super Kill") };
			AwardScore(Killer, 50 * Multi.Value, Names[FMath::Min(Multi.Value - 2, 4)]);
		}
		if (KPS->Streak % 5 == 0)
		{
			AwardScore(Killer, 25 * KPS->Streak, FString::Printf(TEXT("%d Kill Streak"), KPS->Streak));
			Announce(EZSAnnounce::Message, KPS->Team, FString::Printf(TEXT("%s is on a %d kill streak!"), *KPS->GetPlayerName(), KPS->Streak));
		}
		if (ScoresTeamKills() && GS && GS->TeamScores.IsValidIndex(KPS->Team))
		{
			++GS->TeamScores[KPS->Team];
		}
	}

	for (AController* Assister : Assisters)
	{
		if (!Assister || Assister == Killer)
		{
			continue;
		}
		AZSPlayerState* APS = Assister->GetPlayerState<AZSPlayerState>();
		if (APS && VPS && NumTeams > 0 && APS->Team == VPS->Team)
		{
			continue;
		}
		if (APS)
		{
			++APS->Assists;
		}
		AwardScore(Assister, 50, TEXT("Assist"));
	}

	if (VictimController)
	{
		LastKilledBy.Add(VictimController, Killer);
	}

	if (GS)
	{
		FZSKillFeedEntry Entry;
		Entry.Killer = (KPS && !bSuicide) ? KPS->GetPlayerName() : FString();
		Entry.Victim = VPS ? VPS->GetPlayerName() : TEXT("?");
		Entry.Weapon = WeaponName;
		Entry.KillerTeam = KPS ? KPS->Team : ZS_NO_TEAM;
		Entry.VictimTeam = VPS ? VPS->Team : ZS_NO_TEAM;
		Entry.KillerId = KPS ? KPS->GetPlayerId() : -1;
		Entry.VictimId = VPS ? VPS->GetPlayerId() : -1;
		Entry.bHeadshot = bHeadshot;
		GS->MulticastKillFeed(Entry);
	}

	OnPlayerDied(Victim, VictimController, Killer);

	const float Delay = GetRespawnDelay(VictimController);
	if (AZSPlayerController* PC = Cast<AZSPlayerController>(VictimController))
	{
		PC->ClientOnKilled(bSuicide ? nullptr : KPS, (Killer && !bSuicide) ? Killer->GetPawn() : nullptr, WeaponName, Delay);
	}
	if (Delay >= 0.f)
	{
		ScheduleRespawn(VictimController, Delay);
	}
	CheckScoreLimit();
}

// ---------------------------------------------------------------------------------- match flow

void AZSGameMode::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	AZSGameState* GS = GetZSGameState();
	if (!GS || !IsMatchInProgress() || GS->IsMatchOver())
	{
		return;
	}

	const float Now = GetWorld()->GetTimeSeconds();
	TArray<AController*> Ready;
	for (auto It = RespawnQueue.CreateIterator(); It; ++It)
	{
		AController* C = It.Key().Get();
		if (!C)
		{
			It.RemoveCurrent();
		}
		else if (Now >= It.Value())
		{
			Ready.Add(C);
		}
	}
	for (AController* C : Ready)
	{
		RestartPlayer(C);
	}

	TickObjectives(DeltaSeconds);

	ClockAccumulator += DeltaSeconds;
	while (ClockAccumulator >= 1.f && !GS->IsMatchOver())
	{
		ClockAccumulator -= 1.f;
		if (TimeLimit > 0 && GS->TimeRemaining > 0)
		{
			--GS->TimeRemaining;
			if (GS->TimeRemaining == 0)
			{
				OnTimeUp();
			}
		}
		// Anyone without a body who is not queued (late joiners, odd cases) gets one.
		for (AController* C : GetAllControllers())
		{
			if (!C->GetPawn() && !RespawnQueue.Contains(C) && GetRespawnDelay(C) >= 0.f)
			{
				ScheduleRespawn(C, 1.f);
			}
		}
		if (GS->HostName.IsEmpty())
		{
			if (const APlayerController* Local = GetWorld()->GetFirstPlayerController())
			{
				if (Local->IsLocalController() && Local->PlayerState)
				{
					GS->HostName = Local->PlayerState->GetPlayerName();
				}
			}
		}
	}
}

void AZSGameMode::CheckScoreLimit()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || GS->IsMatchOver() || ScoreLimit <= 0)
	{
		return;
	}
	if (NumTeams > 0)
	{
		for (int32 Team = 0; Team < GS->TeamScores.Num(); ++Team)
		{
			if (GS->TeamScores[Team] >= ScoreLimit)
			{
				EndMatchWithWinner(Team, nullptr);
				return;
			}
		}
	}
	else
	{
		for (APlayerState* PS : GS->PlayerArray)
		{
			const AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS);
			if (ZPS && ZPS->Kills >= ScoreLimit)
			{
				EndMatchWithWinner(ZS_NO_TEAM, PS);
				return;
			}
		}
	}
}

void AZSGameMode::OnTimeUp()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS)
	{
		return;
	}
	if (NumTeams > 0)
	{
		int32 Best = -1;
		int32 BestScore = -1;
		bool bTie = false;
		for (int32 Team = 0; Team < GS->TeamScores.Num(); ++Team)
		{
			if (GS->TeamScores[Team] > BestScore)
			{
				Best = Team;
				BestScore = GS->TeamScores[Team];
				bTie = false;
			}
			else if (GS->TeamScores[Team] == BestScore)
			{
				bTie = true;
			}
		}
		EndMatchWithWinner(bTie ? -1 : Best, nullptr);
	}
	else
	{
		TArray<AZSPlayerState*> Sorted = GS->GetSortedPlayers();
		EndMatchWithWinner(ZS_NO_TEAM, Sorted.Num() > 0 ? Sorted[0] : nullptr);
	}
}

void AZSGameMode::EndMatchWithWinner(int32 Team, APlayerState* Player)
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || GS->IsMatchOver())
	{
		return;
	}
	GS->WinningTeam = NumTeams > 0 ? Team : -1;
	GS->WinningPlayer = Player;
	FString Text;
	if (Player)
	{
		Text = FString::Printf(TEXT("%s wins!"), *Player->GetPlayerName());
	}
	else if (NumTeams > 0 && Team >= 0)
	{
		Text = FString::Printf(TEXT("%s team wins!"), *ZS::TeamName(Team));
	}
	else
	{
		Text = TEXT("Draw!");
	}
	Announce(EZSAnnounce::RoundWon, Team, Text);
	RespawnQueue.Empty();
	EndMatch();
	if (!bTravelScheduled)
	{
		bTravelScheduled = true;
		GetWorldTimerManager().SetTimer(TravelTimer, this, &AZSGameMode::TravelToNextMap, 15.f, false);
	}
}

void AZSGameMode::TravelToNextMap()
{
	FZSMatchSettings Next;
	Next.Mode = ModeType;
	Next.MapSize = MapSize;
	Next.LobbySize = LobbySize;
	Next.BotDifficulty = BotDifficulty;
	const int32 NewSeed = FMath::RandRange(1, 999999);
	FString URL = FString::Printf(TEXT("%s?%s"), UZSGameInstance::MatchMap, *UZSGameInstance::BuildMatchOptions(Next, NewSeed));
	if (GetNetMode() == NM_ListenServer)
	{
		URL += TEXT("?listen");
	}
	UE_LOG(LogZekk, Log, TEXT("Rotating to a new map: %s"), *URL);
	GetWorld()->ServerTravel(URL, true);
}

FZSBotGoal AZSGameMode::GetBotGoal(AZSBotController* Bot) const
{
	return FZSBotGoal();
}
