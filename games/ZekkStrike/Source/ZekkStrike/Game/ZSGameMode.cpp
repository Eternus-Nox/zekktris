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
#include "Game/ZSKillstreaks.h"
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

	// Taking over a match whose host left: pick up where it was.
	UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	if (GI && UGameplayStatics::HasOption(Options, TEXT("migrate")) && GI->Migration.bValid)
	{
		bRestoring = true;
		Restore = GI->Migration;
		GI->Migration.bValid = false;
		for (const FZSMigrationPlayer& Record : Restore.Players)
		{
			(Record.bBot ? PendingBots : PendingHumans).Add(Record);
		}
		UE_LOG(LogZekk, Log, TEXT("Host migration: restoring match %s (%d players, %d bots)"), *Restore.MigrationId, PendingHumans.Num(), PendingBots.Num());
	}
	ApplyConfigToGameState();
}

void AZSGameMode::InitGameState()
{
	Super::InitGameState();
	ApplyConfigToGameState();
}

void AZSGameMode::ApplyConfigToGameState()
{
	if (AZSGameState* GS = GetZSGameState())
	{
		GS->Mode = ModeType;
		GS->NumTeams = NumTeams;
		GS->TeamScores.Init(0, FMath::Max(NumTeams, 0));
		GS->TeamUAVEnd.Init(0.f, FMath::Max(NumTeams, 0));
		GS->ScoreLimit = ScoreLimit;
		GS->TimeRemaining = TimeLimit;
		GS->WinningTeam = -2;
		GS->LobbySize = LobbySize;
		GS->BotDifficulty = BotDifficulty;
		if (GS->MigrationId.IsEmpty())
		{
			GS->MigrationId = FGuid::NewGuid().ToString(EGuidFormats::Digits);
		}
		if (bRestoring)
		{
			GS->bHostMigrating = true;
			GS->MigrationExpected = PendingHumans.Num();
			GS->bPartyStart = Restore.bPartyLaunch;
			GS->bPrivateMatch = Restore.bPrivate;
		}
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
	if (bRestoring)
	{
		RestoreFromMigration();
	}
	Super::StartPlay();
	BalanceBots();
}

// ---------------------------------------------------------------------------------- host migration

void AZSGameMode::RestoreFromMigration()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS)
	{
		return;
	}
	if (Restore.bPartyLaunch)
	{
		// A fresh match: nothing to restore but the party's teams (applied as they join).
		MigrationDeadline = GetWorld()->GetTimeSeconds() + PartyWaitTime;
		return;
	}
	if (Restore.TeamScores.Num() == GS->TeamScores.Num())
	{
		GS->TeamScores = Restore.TeamScores;
	}
	if (TimeLimit > 0 && Restore.TimeRemaining > 0)
	{
		GS->TimeRemaining = FMath::Min(Restore.TimeRemaining, TimeLimit);
	}
	RestoreModeState(Restore);
	MigrationDeadline = GetWorld()->GetTimeSeconds() + MigrationWaitTime;
}

bool AZSGameMode::ClaimMigrationRecord(AZSPlayerState* PS)
{
	if (!bRestoring || !PS)
	{
		return false;
	}
	// Match on the online id first, then on the name (ids can be missing on LAN).
	const FString Key = PS->GetMigrationKey();
	int32 Found = PendingHumans.IndexOfByPredicate([&Key](const FZSMigrationPlayer& R) { return R.Key == Key; });
	if (Found == INDEX_NONE)
	{
		const FString Name = PS->GetPlayerName();
		Found = PendingHumans.IndexOfByPredicate([&Name](const FZSMigrationPlayer& R) { return R.Name == Name; });
	}
	if (Found == INDEX_NONE)
	{
		return false;
	}
	PS->ApplyMigrationRecord(PendingHumans[Found]);
	PendingHumans.RemoveAt(Found);
	if (AZSGameState* GS = GetZSGameState())
	{
		++GS->MigrationArrived;
	}
	return true;
}

bool AZSGameMode::IsWaitingForMigration() const
{
	const AZSGameState* GS = GetZSGameState();
	return GS && GS->bHostMigrating;
}

void AZSGameMode::TickMigration()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || !GS->bHostMigrating)
	{
		return;
	}
	const float Now = GetWorld()->GetTimeSeconds();
	if (GS->MigrationResumeTime <= 0.f)
	{
		if (PendingHumans.Num() == 0 || Now >= MigrationDeadline)
		{
			GS->MigrationResumeTime = GS->GetServerWorldTimeSeconds() + MigrationCountdown;
		}
		return;
	}
	if (GS->GetServerWorldTimeSeconds() < GS->MigrationResumeTime)
	{
		return;
	}
	// Go: whoever did not make it back is replaced by a bot.
	GS->bHostMigrating = false;
	GS->MigrationResumeTime = 0.f;
	PendingHumans.Empty();
	PendingBots.Empty();
	bRestoring = false;
	BalanceBots();
	Announce(EZSAnnounce::Message, ZS_NO_TEAM, GS->bPartyStart ? TEXT("Party ready - good luck!") : TEXT("Host migration complete - match resumed"));
	OnMigrationResumed();
}

void AZSGameMode::UpdateSuccessors()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS)
	{
		return;
	}
	// Rank the remote players by their connection to us: the lowest ping is the most
	// likely to give everyone a good game if they have to host.
	TArray<TPair<float, FString>> Ranked;
	for (FConstPlayerControllerIterator It = GetWorld()->GetPlayerControllerIterator(); It; ++It)
	{
		const APlayerController* PC = It->Get();
		const AZSPlayerState* PS = PC ? PC->GetPlayerState<AZSPlayerState>() : nullptr;
		if (!PS || PC->IsLocalController() || PS->IsOnlyASpectator())
		{
			continue;
		}
		Ranked.Emplace(PS->GetPingInMilliseconds(), PS->GetMigrationKey());
	}
	Ranked.Sort([](const TPair<float, FString>& A, const TPair<float, FString>& B)
	{
		return A.Key < B.Key - 5.f || (FMath::Abs(A.Key - B.Key) <= 5.f && A.Value < B.Value);
	});
	TArray<FString> Order;
	for (const TPair<float, FString>& Entry : Ranked)
	{
		Order.Add(Entry.Value);
	}
	if (Order != GS->Successors)
	{
		GS->Successors = Order;
	}
}

void AZSGameMode::NotifyHostLeaving()
{
	AZSGameState* GS = GetZSGameState();
	if (GS && !GS->IsMatchOver() && GetNetMode() == NM_ListenServer && GS->Successors.Num() > 0)
	{
		UE_LOG(LogZekk, Log, TEXT("Host leaving: handing the match to %s"), *GS->Successors[0]);
		GS->MulticastHostLeaving();
	}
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
	// Came with a party: join our friends if there is room on their team.
	const AZSPlayerState* JoiningPS = Joining ? Joining->GetPlayerState<AZSPlayerState>() : nullptr;
	if (JoiningPS && !JoiningPS->PartyId.IsEmpty())
	{
		TArray<int32> Mates;
		Mates.Init(0, NumTeams);
		for (AController* C : GetAllControllers())
		{
			const AZSPlayerState* Other = C && C != Joining ? C->GetPlayerState<AZSPlayerState>() : nullptr;
			if (Other && Other->PartyId == JoiningPS->PartyId && Mates.IsValidIndex(Other->Team))
			{
				++Mates[Other->Team];
			}
		}
		const int32 Capacity = TeamSize > 0 ? TeamSize : FMath::Max(1, LobbySize / NumTeams);
		int32 PartyTeam = INDEX_NONE;
		for (int32 Team = 0; Team < NumTeams; ++Team)
		{
			if (Mates[Team] > 0 && Humans[Team] < Capacity && (PartyTeam == INDEX_NONE || Mates[Team] > Mates[PartyTeam]))
			{
				PartyTeam = Team;
			}
		}
		if (PartyTeam != INDEX_NONE)
		{
			return PartyTeam;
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

FString AZSGameMode::InitNewPlayer(APlayerController* NewPlayerController, const FUniqueNetIdRepl& UniqueId, const FString& Options, const FString& Portal)
{
	const FString Error = Super::InitNewPlayer(NewPlayerController, UniqueId, Options, Portal);
	if (AZSPlayerState* PS = NewPlayerController ? NewPlayerController->GetPlayerState<AZSPlayerState>() : nullptr)
	{
		PS->PartyId = UGameplayStatics::ParseOption(Options, TEXT("party")).Left(16);
	}
	return Error;
}

void AZSGameMode::PostLogin(APlayerController* NewPlayer)
{
	if (AZSPlayerState* PS = NewPlayer ? NewPlayer->GetPlayerState<AZSPlayerState>() : nullptr)
	{
		// Back from a host migration: same team and scores as before.
		if (!ClaimMigrationRecord(PS))
		{
			PS->Team = PickTeamForHuman(NewPlayer);
		}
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
				GS->HostKey = PS->GetMigrationKey();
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
		// Host migration: the old match's bots come back as they were.
		if (PendingBots.Num() > 0)
		{
			PS->ApplyMigrationRecord(PendingBots[0]);
			PendingBots.RemoveAt(0);
		}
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
	// While a migrated match waits for its players, keep their slots free.
	const int32 Reserved = (GS && GS->bHostMigrating) ? PendingHumans.Num() : 0;
	const int32 Wanted = FMath::Max(0, LobbySize - CountHumans() - Reserved);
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
	ApplySpawnLoadout(PlayerPawn->GetController(), Character);
}

void AZSGameMode::ApplySpawnLoadout(AController* Controller, AZSCharacter* Character)
{
	if (!Character)
	{
		return;
	}
	const FZSLoadout Loadout = GetSpawnLoadout(Controller);
	// Perks first: some of them change what the loadout gives (Tactician).
	if (AZSPlayerState* PS = Controller ? Controller->GetPlayerState<AZSPlayerState>() : nullptr)
	{
		PS->PerkMask = Loadout.GetPerkMask();
	}
	Character->EquipLoadout(Loadout, UsesSingleWeapon());
}

FZSLoadout AZSGameMode::GetSpawnLoadout(AController* Controller) const
{
	if (const AZSPlayerController* PC = Cast<AZSPlayerController>(Controller))
	{
		return PC->GetLoadoutForSpawn();
	}
	if (const AZSBotController* Bot = Cast<AZSBotController>(Controller))
	{
		return Bot->GetLoadout();
	}
	return ZSWeaponDB::DefaultLoadout(0);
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
		if (KPS->HasPerk(EZSPerk::Scavenger))
		{
			if (AZSCharacter* KillerCharacter = Cast<AZSCharacter>(Killer->GetPawn()))
			{
				KillerCharacter->Scavenge();
			}
		}
		GrantKillstreaks(Killer, KPS);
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

	LastKillWeaponName = WeaponName;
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

	TickMigration();
	if (!GS->bHostMigrating)
	{
		TickObjectives(DeltaSeconds);
	}

	ClockAccumulator += DeltaSeconds;
	while (ClockAccumulator >= 1.f && !GS->IsMatchOver())
	{
		ClockAccumulator -= 1.f;
		UpdateSuccessors();
		if (TimeLimit > 0 && GS->TimeRemaining > 0 && !GS->bHostMigrating)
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
					if (const AZSPlayerState* LocalPS = Cast<AZSPlayerState>(Local->PlayerState))
					{
						GS->HostKey = LocalPS->GetMigrationKey();
					}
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

// ---------------------------------------------------------------------------------- killstreaks

void AZSGameMode::GrantKillstreaks(AController* Killer, AZSPlayerState* KPS)
{
	if (!AllowsKillstreaks() || !Killer || !KPS)
	{
		return;
	}
	const int32 Discount = KPS->HasPerk(EZSPerk::Hardline) ? 1 : 0;
	for (EZSKillstreak Streak : { EZSKillstreak::UAV, EZSKillstreak::Mortar, EZSKillstreak::Drone })
	{
		if (KPS->Streak != ZS::KillstreakCost(Streak) - Discount)
		{
			continue;
		}
		KPS->Killstreaks.Add(Streak);
		if (AZSPlayerController* PC = Cast<AZSPlayerController>(Killer))
		{
			PC->ClientKillstreakEarned(Streak);
		}
		else if (Killer->IsA<AZSBotController>())
		{
			// Bots call theirs in straight away (next tick, outside the kill bookkeeping).
			TWeakObjectPtr<AController> WeakBot = Killer;
			GetWorldTimerManager().SetTimerForNextTick(FTimerDelegate::CreateWeakLambda(this, [this, WeakBot]()
			{
				if (AController* Bot = WeakBot.Get())
				{
					ActivateKillstreak(Bot);
				}
			}));
		}
	}
}

void AZSGameMode::ActivateKillstreak(AController* Controller)
{
	AZSPlayerState* PS = Controller ? Controller->GetPlayerState<AZSPlayerState>() : nullptr;
	AZSGameState* GS = GetZSGameState();
	if (!PS || !GS || PS->Killstreaks.Num() == 0 || GS->IsGameplayFrozen() || !Map)
	{
		return;
	}
	const EZSKillstreak Streak = PS->Killstreaks.Pop();
	const float Now = GS->GetServerWorldTimeSeconds();
	const FString Who = PS->GetPlayerName();

	// Enemy positions, used to aim the mortar and the drone.
	TArray<FVector> EnemySpots;
	for (AController* C : GetAllControllers())
	{
		const AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (Character && Character->IsAlive() && C != Controller && GS->AreEnemies(PS, C->PlayerState))
		{
			EnemySpots.Add(Character->GetActorLocation());
		}
	}

	switch (Streak)
	{
	case EZSKillstreak::UAV:
	{
		const float Duration = 30.f;
		if (GS->IsTeamMode() && GS->TeamUAVEnd.IsValidIndex(PS->Team))
		{
			GS->TeamUAVEnd[PS->Team] = FMath::Max(GS->TeamUAVEnd[PS->Team], Now) + Duration;
		}
		else
		{
			PS->UAVEndTime = FMath::Max(PS->UAVEndTime, Now) + Duration;
		}
		Announce(EZSAnnounce::Message, PS->Team, FString::Printf(TEXT("%s called in a UAV"), *Who));
		break;
	}
	case EZSKillstreak::Mortar:
	{
		// Five shells: on enemies where possible, otherwise around the middle of the map.
		TArray<FVector> Targets;
		FRandomStream Rng(FMath::Rand());
		for (int32 Index = 0; Index < 5; ++Index)
		{
			FVector Spot = EnemySpots.Num() > 0 ? EnemySpots[Index % EnemySpots.Num()] : Map->RandomOpenPoint(Rng, Map->GetHalfExtent() * 0.5f);
			Spot += FVector(Rng.FRandRange(-250.f, 250.f), Rng.FRandRange(-250.f, 250.f), 0.f);
			Targets.Add(Map->GetGroundPoint(FVector2D(Spot.X, Spot.Y)));
		}
		FActorSpawnParameters Params;
		Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		if (AZSMortarStrike* Strike = GetWorld()->SpawnActor<AZSMortarStrike>(AZSMortarStrike::StaticClass(), FTransform::Identity, Params))
		{
			Strike->Init(Controller, Targets, Now + 2.5f, 0.45f);
		}
		Announce(EZSAnnounce::Message, PS->Team, FString::Printf(TEXT("%s called in a Mortar Strike!"), *Who));
		break;
	}
	case EZSKillstreak::Drone:
	{
		FVector Center = FVector::ZeroVector;
		for (const FVector& Spot : EnemySpots)
		{
			Center += Spot / FMath::Max(1, EnemySpots.Num());
		}
		const FVector Start = Map->GetGroundPoint(FVector2D(Center.X, Center.Y)) + FVector(0.f, 0.f, AZSAttackDrone::Altitude + 800.f);
		const FTransform Transform(Start);
		if (AZSAttackDrone* Drone = GetWorld()->SpawnActorDeferred<AZSAttackDrone>(AZSAttackDrone::StaticClass(), Transform, nullptr, nullptr, ESpawnActorCollisionHandlingMethod::AlwaysSpawn))
		{
			Drone->Init(Controller, PS->Team, FVector(Center.X, Center.Y, 0.f));
			Drone->FinishSpawning(Transform);
		}
		Announce(EZSAnnounce::Message, PS->Team, FString::Printf(TEXT("%s launched an Attack Drone!"), *Who));
		break;
	}
	default:
		break;
	}
}

FZSBotGoal AZSGameMode::GetBotGoal(AZSBotController* Bot) const
{
	return FZSBotGoal();
}
