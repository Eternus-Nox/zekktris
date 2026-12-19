#include "Game/ZSGameMode_SND.h"
#include "Game/ZSGameState.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "Player/ZSPlayerController.h"
#include "AI/ZSBotController.h"
#include "World/ZSObjectives.h"
#include "GameFramework/CharacterMovementComponent.h"
#include "Engine/World.h"
#include "TimerManager.h"

AZSGameMode_SND::AZSGameMode_SND()
{
	ModeType = EZSMode::SND;
	NumTeams = 2;
	ScoreLimit = RoundsToWin;
	TimeLimit = 0; // rounds keep their own clock
}

void AZSGameMode_SND::SetupObjectives()
{
	FActorSpawnParameters Params;
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	for (int32 Index = 0; Index < 2; ++Index)
	{
		AZSBombSite* Site = GetWorld()->SpawnActor<AZSBombSite>(AZSBombSite::StaticClass(), FTransform(Map->GetSiteLocation(Index)), Params);
		Site->Init(Index);
		Sites.Add(Site);
	}
	Bomb = GetWorld()->SpawnActor<AZSBomb>(AZSBomb::StaticClass(), FTransform(Map->GetBaseLocation(0)), Params);
	Bomb->Drop(Map->GetBaseLocation(0));
	if (AZSGameState* GS = GetZSGameState())
	{
		GS->AttackingTeam = 0;
		GS->Round = 0;
	}
}

void AZSGameMode_SND::HandleMatchHasStarted()
{
	Super::HandleMatchHasStarted();
	// Next tick, so the bots added in StartPlay are part of round one. A migrated match
	// starts its round once everyone has reconnected (OnMigrationResumed).
	if (!IsWaitingForMigration())
	{
		GetWorldTimerManager().SetTimerForNextTick(this, &AZSGameMode_SND::StartRound);
	}
}

void AZSGameMode_SND::RestoreModeState(const FZSMigrationSnapshot& Snapshot)
{
	AZSGameState* GS = GetZSGameState();
	if (!GS)
	{
		return;
	}
	// The round that was interrupted is played again; a finished round stays finished.
	GS->AttackingTeam = FMath::Clamp(Snapshot.AttackingTeam, 0, 1);
	GS->Round = Snapshot.bRoundOver ? Snapshot.Round : FMath::Max(0, Snapshot.Round - 1);
	bSidesSwapped = GS->AttackingTeam != 0;
}

void AZSGameMode_SND::OnMigrationResumed()
{
	StartRound();
}

void AZSGameMode_SND::PostLogin(APlayerController* NewPlayer)
{
	Super::PostLogin(NewPlayer);
	// Joined mid-round: spectate until the next round (Super may already have spawned them).
	const AZSGameState* GS = GetZSGameState();
	if (GS && GS->RoundPhase != EZSRoundPhase::Prep && GS->RoundPhase != EZSRoundPhase::None)
	{
		if (APawn* Pawn = NewPlayer->GetPawn())
		{
			Pawn->Destroy();
		}
		if (AZSPlayerController* PC = Cast<AZSPlayerController>(NewPlayer))
		{
			PC->ClientOnKilled(nullptr, nullptr, TEXT("Joined mid-round"), -1.f);
		}
	}
}

int32 AZSGameMode_SND::GetSpawnEnd(AController* Controller) const
{
	const AZSGameState* GS = GetZSGameState();
	const int32 Team = GetTeamOf(Controller);
	return (GS && Team == GS->AttackingTeam) ? 0 : 1;
}

FVector AZSGameMode_SND::GroundUnder(const FVector& Location) const
{
	FHitResult Hit;
	FCollisionQueryParams Query(SCENE_QUERY_STAT(ZSBombDrop), false);
	if (GetWorld()->LineTraceSingleByChannel(Hit, Location + FVector(0.f, 0.f, 50.f), Location - FVector(0.f, 0.f, 5000.f), ECC_Visibility, Query))
	{
		return Hit.ImpactPoint;
	}
	return Map ? Map->GetGroundPoint(FVector2D(Location.X, Location.Y)) : Location;
}

void AZSGameMode_SND::StartRound()
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || GS->IsMatchOver())
	{
		return;
	}
	const int32 Played = GS->GetTeamScore(0) + GS->GetTeamScore(1);
	if (!bSidesSwapped && Played >= SwapAfterRound)
	{
		bSidesSwapped = true;
		GS->AttackingTeam = 1 - GS->AttackingTeam;
		Announce(EZSAnnounce::SidesSwitched, ZS_NO_TEAM, TEXT("Halftime - switching sides"));
	}
	++GS->Round;
	GS->RoundPhase = EZSRoundPhase::Prep;
	GS->PhaseEndTime = GS->GetServerWorldTimeSeconds() + PrepTime;
	BotTargetSite = FMath::RandRange(0, 1);
	Interactor.Reset();
	Planter.Reset();

	// Everyone gets a fresh body at their end of the map.
	for (AController* C : GetAllControllers())
	{
		if (APawn* Pawn = C->GetPawn())
		{
			C->UnPossess();
			Pawn->Destroy();
		}
		if (AZSPlayerState* PS = C->GetPlayerState<AZSPlayerState>())
		{
			PS->bAliveThisRound = true;
		}
		RestartPlayer(C);
	}
	Bomb->Drop(Map->GetBaseLocation(0));
	GiveBombToRandomAttacker();
	Announce(EZSAnnounce::RoundStart, GS->AttackingTeam, FString::Printf(TEXT("Round %d  -  %s attacks"), GS->Round, *ZS::TeamName(GS->AttackingTeam)));
}

void AZSGameMode_SND::GiveBombToRandomAttacker()
{
	const AZSGameState* GS = GetZSGameState();
	TArray<AZSCharacter*> Attackers;
	for (AController* C : GetAllControllers())
	{
		AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (Character && Character->IsAlive() && GS && Character->GetTeam() == GS->AttackingTeam)
		{
			Attackers.Add(Character);
		}
	}
	if (Attackers.Num() > 0)
	{
		// Prefer a human so players get to plant.
		AZSCharacter* Chosen = Attackers[FMath::RandRange(0, Attackers.Num() - 1)];
		for (AZSCharacter* Character : Attackers)
		{
			if (Character->GetController() && Character->GetController()->IsPlayerController() && FMath::RandBool())
			{
				Chosen = Character;
				break;
			}
		}
		Bomb->GiveTo(Chosen);
	}
}

int32 AZSGameMode_SND::CountAlive(int32 Team) const
{
	int32 Count = 0;
	for (AController* C : GetAllControllers())
	{
		const AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (Character && Character->IsAlive() && Character->GetTeam() == Team)
		{
			++Count;
		}
	}
	return Count;
}

void AZSGameMode_SND::OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer)
{
	if (AZSPlayerState* PS = Victim ? Victim->GetZSPlayerState() : nullptr)
	{
		PS->bAliveThisRound = false;
	}
	if (Bomb && Bomb->GetState() == EZSBombState::Carried && Bomb->GetCarrier() == Victim)
	{
		Bomb->Drop(GroundUnder(Victim->GetActorLocation()));
		Announce(EZSAnnounce::Message, GetZSGameState() ? GetZSGameState()->AttackingTeam : 0, TEXT("Bomb dropped"));
	}
	if (Interactor.Get() == Victim)
	{
		Interactor.Reset();
	}
	// Check after this frame so a trade kill counts properly.
	GetWorldTimerManager().SetTimerForNextTick(this, &AZSGameMode_SND::CheckElimination);
}

void AZSGameMode_SND::CheckElimination()
{
	const AZSGameState* GS = GetZSGameState();
	if (!GS || (GS->RoundPhase != EZSRoundPhase::Live && GS->RoundPhase != EZSRoundPhase::Planted))
	{
		return;
	}
	const int32 Attack = GS->AttackingTeam;
	const int32 Defend = 1 - Attack;
	if (CountAlive(Defend) == 0)
	{
		EndRound(Attack, TEXT("Defenders eliminated"));
	}
	else if (CountAlive(Attack) == 0 && GS->RoundPhase != EZSRoundPhase::Planted)
	{
		EndRound(Defend, TEXT("Attackers eliminated"));
	}
}

void AZSGameMode_SND::EndRound(int32 WinningTeam, const FString& Reason)
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || GS->RoundPhase == EZSRoundPhase::RoundOver || GS->IsMatchOver())
	{
		return;
	}
	if (GS->TeamScores.IsValidIndex(WinningTeam))
	{
		++GS->TeamScores[WinningTeam];
	}
	GS->RoundPhase = EZSRoundPhase::RoundOver;
	GS->PhaseEndTime = GS->GetServerWorldTimeSeconds() + RoundOverTime;
	if (AZSCharacter* Busy = Interactor.Get())
	{
		Busy->SetInteractState(0.f, EZSInteract::None);
	}
	Interactor.Reset();

	// Survivors on the winning team get a bonus.
	for (AController* C : GetAllControllers())
	{
		const AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (Character && Character->IsAlive() && Character->GetTeam() == WinningTeam)
		{
			AwardScore(C, 100, TEXT("Round Win"));
		}
	}
	Announce(EZSAnnounce::RoundWon, WinningTeam, FString::Printf(TEXT("%s team wins the round - %s"), *ZS::TeamName(WinningTeam), *Reason));

	if (GS->GetTeamScore(WinningTeam) >= RoundsToWin)
	{
		EndMatchWithWinner(WinningTeam, nullptr);
		return;
	}
	FTimerHandle Handle;
	GetWorldTimerManager().SetTimer(Handle, this, &AZSGameMode_SND::StartRound, RoundOverTime, false);
}

void AZSGameMode_SND::TickObjectives(float DeltaSeconds)
{
	AZSGameState* GS = GetZSGameState();
	if (!GS || !Bomb)
	{
		return;
	}
	const float ServerNow = GS->GetServerWorldTimeSeconds();
	switch (GS->RoundPhase)
	{
	case EZSRoundPhase::Prep:
		if (ServerNow >= GS->PhaseEndTime)
		{
			GS->RoundPhase = EZSRoundPhase::Live;
			GS->PhaseEndTime = ServerNow + RoundTime;
			Announce(EZSAnnounce::Message, ZS_NO_TEAM, TEXT("GO GO GO!"));
		}
		break;
	case EZSRoundPhase::Live:
		if (ServerNow >= GS->PhaseEndTime)
		{
			EndRound(1 - GS->AttackingTeam, TEXT("Time ran out"));
			break;
		}
		// Bomb pickup by attackers.
		if (Bomb->GetState() == EZSBombState::Dropped)
		{
			for (AController* C : GetAllControllers())
			{
				AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
				if (Character && Character->IsAlive() && Character->GetTeam() == GS->AttackingTeam &&
					FVector::Dist(Character->GetActorLocation(), Bomb->GetBombLocation() + FVector(0.f, 0.f, 90.f)) < 200.f)
				{
					Bomb->GiveTo(Character);
					if (AZSPlayerController* PC = Cast<AZSPlayerController>(C))
					{
						PC->ClientScorePopup(TEXT("Picked up the bomb"), 0);
					}
					break;
				}
			}
		}
		TickPlanting(ServerNow);
		break;
	case EZSRoundPhase::Planted:
		if (ServerNow >= Bomb->GetExplodeTime())
		{
			const FVector Where = Bomb->GetBombLocation();
			Bomb->SetExploded();
			for (AController* C : GetAllControllers())
			{
				AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
				if (Character && Character->IsAlive() && FVector::Dist(Character->GetActorLocation(), Where) < 1200.f)
				{
					Character->Kill(Planter.Get(), TEXT("Bomb"));
				}
			}
			if (AController* P = Planter.Get())
			{
				AwardScore(P, 200, TEXT("Bomb Detonated"));
			}
			EndRound(GS->AttackingTeam, TEXT("Target destroyed"));
			break;
		}
		TickPlanting(ServerNow);
		break;
	default:
		break;
	}
}

void AZSGameMode_SND::TickPlanting(float Now)
{
	AZSGameState* GS = GetZSGameState();
	const bool bPlanted = GS->RoundPhase == EZSRoundPhase::Planted;
	const EZSInteract Kind = bPlanted ? EZSInteract::Defuse : EZSInteract::Plant;
	const float Needed = bPlanted ? DefuseTime : PlantTime;

	// Validate the current interactor.
	AZSCharacter* Current = Interactor.Get();
	auto CanInteract = [&](const AZSCharacter* Character, int32* OutSite)
	{
		if (!Character || !Character->IsAlive() || !Character->WantsInteract() || !Character->GetCharacterMovement()->IsMovingOnGround())
		{
			return false;
		}
		if (bPlanted)
		{
			return Character->GetTeam() != GS->AttackingTeam &&
				FVector::Dist(Character->GetActorLocation(), Bomb->GetBombLocation() + FVector(0.f, 0.f, 90.f)) < 220.f;
		}
		if (Character->GetTeam() != GS->AttackingTeam || Bomb->GetCarrier() != Character)
		{
			return false;
		}
		for (AZSBombSite* Site : Sites)
		{
			if (Site && FVector::Dist2D(Character->GetActorLocation(), Site->GetActorLocation()) < AZSBombSite::PlantRadius)
			{
				if (OutSite)
				{
					*OutSite = Site->GetSiteIndex();
				}
				return true;
			}
		}
		return false;
	};

	if (Current && !CanInteract(Current, nullptr))
	{
		Current->SetInteractState(0.f, EZSInteract::None);
		Interactor.Reset();
		Current = nullptr;
	}
	if (!Current)
	{
		for (AController* C : GetAllControllers())
		{
			AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
			if (CanInteract(Character, nullptr))
			{
				Interactor = Character;
				InteractStart = Now;
				Current = Character;
				break;
			}
		}
	}
	if (!Current)
	{
		return;
	}
	const float Progress = FMath::Clamp((Now - InteractStart) / Needed, 0.f, 1.f);
	Current->SetInteractState(Progress, Kind);
	if (Progress < 1.f)
	{
		return;
	}
	Current->SetInteractState(0.f, EZSInteract::None);
	Interactor.Reset();
	if (bPlanted)
	{
		Bomb->SetDefused();
		if (AZSPlayerState* PS = Current->GetZSPlayerState())
		{
			++PS->Objectives;
		}
		AwardScore(Current->GetController(), 300, TEXT("Bomb Defused"));
		Announce(EZSAnnounce::BombDefused, 1 - GS->AttackingTeam, TEXT("Bomb defused!"));
		EndRound(1 - GS->AttackingTeam, TEXT("Bomb defused"));
	}
	else
	{
		int32 SiteIndex = 0;
		CanInteract(Current, &SiteIndex);
		Bomb->Plant(GroundUnder(Current->GetActorLocation()), SiteIndex, Now + FuseTime);
		Planter = Current->GetController();
		GS->RoundPhase = EZSRoundPhase::Planted;
		GS->PhaseEndTime = Now + FuseTime;
		if (AZSPlayerState* PS = Current->GetZSPlayerState())
		{
			++PS->Objectives;
		}
		AwardScore(Current->GetController(), 200, TEXT("Bomb Planted"));
		Announce(EZSAnnounce::BombPlanted, GS->AttackingTeam, FString::Printf(TEXT("Bomb planted at %s!"), SiteIndex == 0 ? TEXT("A") : TEXT("B")));
	}
}

FZSBotGoal AZSGameMode_SND::GetBotGoal(AZSBotController* Bot) const
{
	FZSBotGoal Goal;
	const AZSCharacter* Me = Bot ? Cast<AZSCharacter>(Bot->GetPawn()) : nullptr;
	const AZSGameState* GS = GetZSGameState();
	if (!Me || !GS || !Bomb || Sites.Num() < 2)
	{
		return Goal;
	}
	Goal.bValid = true;
	const bool bAttacker = Me->GetTeam() == GS->AttackingTeam;
	const int32 Index = Bot->GetBotIndex();
	auto SitePos = [&](int32 Site) { return Sites[Site]->GetActorLocation(); };

	if (GS->RoundPhase == EZSRoundPhase::Planted)
	{
		Goal.Location = Bomb->GetBombLocation();
		if (bAttacker)
		{
			Goal.bHold = true;
			Goal.AcceptRadius = 900.f;
		}
		else
		{
			Goal.bInteract = true;
			Goal.AcceptRadius = 120.f;
		}
		return Goal;
	}
	if (bAttacker)
	{
		if (Bomb->GetCarrier() == Me)
		{
			Goal.Location = SitePos(BotTargetSite);
			Goal.bInteract = true;
			Goal.AcceptRadius = 150.f;
			return Goal;
		}
		if (Bomb->GetState() == EZSBombState::Dropped && Index % 2 == 0)
		{
			Goal.Location = Bomb->GetBombLocation();
			Goal.AcceptRadius = 60.f;
			return Goal;
		}
		if (Bomb->GetCarrier())
		{
			// Escort the carrier, a little ahead.
			Goal.Location = FMath::Lerp(Bomb->GetCarrier()->GetActorLocation(), SitePos(BotTargetSite), 0.25f);
			Goal.AcceptRadius = 700.f;
			return Goal;
		}
		Goal.Location = SitePos(Index % 2);
		Goal.AcceptRadius = 700.f;
		return Goal;
	}
	// Defenders split between the two sites and hold.
	Goal.Location = SitePos(Index % 2) + FVector(FMath::Sin(Index * 2.1f), FMath::Cos(Index * 2.1f), 0.f) * 600.f;
	Goal.bHold = true;
	Goal.AcceptRadius = 350.f;
	return Goal;
}
