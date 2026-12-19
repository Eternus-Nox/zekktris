#include "Game/ZSGameModes.h"
#include "Game/ZSGameState.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "AI/ZSBotController.h"
#include "World/ZSObjectives.h"
#include "Engine/World.h"

// ---------------------------------------------------------------------------- FFA / TDM / Duos

AZSGameMode_FFA::AZSGameMode_FFA()
{
	ModeType = EZSMode::FFA;
	NumTeams = 0;
	ScoreLimit = 30;
	TimeLimit = 600;
}

AZSGameMode_TDM::AZSGameMode_TDM()
{
	ModeType = EZSMode::TDM;
	NumTeams = 2;
	ScoreLimit = 75;
	TimeLimit = 600;
}

int32 AZSGameMode_TDM::GetSpawnEnd(AController* Controller) const
{
	// Teams start on opposite sides of the map, then spawns go dynamic (CoD style).
	return GetWorld()->GetTimeSeconds() - MatchStartTime < 8.f ? GetTeamOf(Controller) : -1;
}

AZSGameMode_Duos::AZSGameMode_Duos()
{
	ModeType = EZSMode::Duos;
	NumTeams = 5;
	TeamSize = 2;
	ScoreLimit = 30;
	TimeLimit = 600;
}

// ---------------------------------------------------------------------------- CTF

namespace
{
	constexpr float FlagTouchRadius = 190.f;
	constexpr float CaptureRadius = 320.f;
	constexpr float FlagAutoReturn = 25.f;
}

AZSGameMode_CTF::AZSGameMode_CTF()
{
	ModeType = EZSMode::CTF;
	NumTeams = 2;
	ScoreLimit = 3;
	TimeLimit = 600;
}

void AZSGameMode_CTF::SetupObjectives()
{
	for (int32 Team = 0; Team < 2; ++Team)
	{
		FActorSpawnParameters Params;
		Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		const FVector Home = Map->GetBaseLocation(Team);
		AZSFlag* Flag = GetWorld()->SpawnActor<AZSFlag>(AZSFlag::StaticClass(), FTransform(Home), Params);
		Flag->Init(Team, Home);
		Flags.Add(Flag);
	}
}

AZSFlag* AZSGameMode_CTF::GetFlag(int32 Team) const
{
	return Flags.IsValidIndex(Team) ? Flags[Team].Get() : nullptr;
}

AZSFlag* AZSGameMode_CTF::FlagCarriedBy(const AZSCharacter* Character) const
{
	for (AZSFlag* Flag : Flags)
	{
		if (Flag && Flag->GetState() == EZSFlagState::Carried && Flag->GetCarrier() == Character)
		{
			return Flag;
		}
	}
	return nullptr;
}

FVector AZSGameMode_CTF::GroundUnder(const FVector& Location) const
{
	FHitResult Hit;
	FCollisionQueryParams Query(SCENE_QUERY_STAT(ZSFlagDrop), false);
	if (GetWorld()->LineTraceSingleByChannel(Hit, Location + FVector(0.f, 0.f, 50.f), Location - FVector(0.f, 0.f, 5000.f), ECC_Visibility, Query))
	{
		return Hit.ImpactPoint;
	}
	return Map ? Map->GetGroundPoint(FVector2D(Location.X, Location.Y)) : Location;
}

void AZSGameMode_CTF::OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer)
{
	if (AZSFlag* Flag = FlagCarriedBy(Victim))
	{
		Flag->Drop(GroundUnder(Victim->GetActorLocation()));
		Announce(EZSAnnounce::FlagDropped, Flag->GetTeam(), FString::Printf(TEXT("%s flag dropped"), *ZS::TeamName(Flag->GetTeam())));
		if (Killer && Killer != VictimController)
		{
			AwardScore(Killer, 100, TEXT("Carrier Kill"));
		}
	}
}

void AZSGameMode_CTF::TickObjectives(float DeltaSeconds)
{
	AZSGameState* GS = GetZSGameState();
	const float Now = GetWorld()->GetTimeSeconds();

	TArray<AZSCharacter*> Alive;
	for (AController* C : GetAllControllers())
	{
		AZSCharacter* Character = Cast<AZSCharacter>(C->GetPawn());
		if (Character && Character->IsAlive())
		{
			Alive.Add(Character);
		}
	}

	for (AZSFlag* Flag : Flags)
	{
		if (!Flag)
		{
			continue;
		}
		const int32 FlagTeam = Flag->GetTeam();
		switch (Flag->GetState())
		{
		case EZSFlagState::Carried:
		{
			AZSCharacter* Carrier = Flag->GetCarrier();
			if (!Carrier || !Carrier->IsAlive())
			{
				Flag->Drop(GroundUnder(Carrier ? Carrier->GetActorLocation() : Flag->GetActorLocation()));
				break;
			}
			// Capture: carrier reaches their own flag stand while their flag is home.
			const int32 CarrierTeam = Carrier->GetTeam();
			AZSFlag* OwnFlag = GetFlag(CarrierTeam);
			if (OwnFlag && OwnFlag->GetState() == EZSFlagState::Home &&
				FVector::Dist2D(Carrier->GetActorLocation(), OwnFlag->GetHomeLocation()) < CaptureRadius &&
				FMath::Abs(Carrier->GetActorLocation().Z - OwnFlag->GetHomeLocation().Z) < 300.f)
			{
				Flag->ReturnHome();
				if (GS && GS->TeamScores.IsValidIndex(CarrierTeam))
				{
					++GS->TeamScores[CarrierTeam];
				}
				if (AZSPlayerState* PS = Carrier->GetZSPlayerState())
				{
					++PS->Objectives;
				}
				AwardScore(Carrier->GetController(), 300, TEXT("Flag Capture"));
				Announce(EZSAnnounce::FlagCaptured, CarrierTeam, FString::Printf(TEXT("%s team captured the flag!"), *ZS::TeamName(CarrierTeam)));
				CheckScoreLimit();
			}
			break;
		}
		case EZSFlagState::Dropped:
		{
			if (Now - Flag->GetDroppedTime() > FlagAutoReturn)
			{
				Flag->ReturnHome();
				Announce(EZSAnnounce::FlagReturned, FlagTeam, FString::Printf(TEXT("%s flag returned"), *ZS::TeamName(FlagTeam)));
				break;
			}
			for (AZSCharacter* Character : Alive)
			{
				if (FVector::Dist(Character->GetActorLocation(), Flag->GetFlagLocation() + FVector(0.f, 0.f, 90.f)) > FlagTouchRadius + 60.f)
				{
					continue;
				}
				if (Character->GetTeam() == FlagTeam)
				{
					Flag->ReturnHome();
					if (AZSPlayerState* PS = Character->GetZSPlayerState())
					{
						++PS->Objectives;
					}
					AwardScore(Character->GetController(), 100, TEXT("Flag Return"));
					Announce(EZSAnnounce::FlagReturned, FlagTeam, FString::Printf(TEXT("%s flag returned"), *ZS::TeamName(FlagTeam)));
				}
				else if (!FlagCarriedBy(Character))
				{
					Flag->PickUp(Character);
					AwardScore(Character->GetController(), 50, TEXT("Flag Pickup"));
					Announce(EZSAnnounce::FlagTaken, FlagTeam, FString::Printf(TEXT("%s flag taken by %s"), *ZS::TeamName(FlagTeam), *Character->GetZSPlayerState()->GetPlayerName()));
				}
				break;
			}
			break;
		}
		case EZSFlagState::Home:
		{
			for (AZSCharacter* Character : Alive)
			{
				if (Character->GetTeam() != FlagTeam && !FlagCarriedBy(Character) &&
					FVector::Dist2D(Character->GetActorLocation(), Flag->GetHomeLocation()) < FlagTouchRadius &&
					FMath::Abs(Character->GetActorLocation().Z - Flag->GetHomeLocation().Z) < 250.f)
				{
					Flag->PickUp(Character);
					AwardScore(Character->GetController(), 50, TEXT("Flag Taken"));
					Announce(EZSAnnounce::FlagTaken, FlagTeam, FString::Printf(TEXT("%s flag taken by %s"), *ZS::TeamName(FlagTeam), *Character->GetZSPlayerState()->GetPlayerName()));
					break;
				}
			}
			break;
		}
		}
	}
}

FZSBotGoal AZSGameMode_CTF::GetBotGoal(AZSBotController* Bot) const
{
	FZSBotGoal Goal;
	const AZSCharacter* Me = Bot ? Cast<AZSCharacter>(Bot->GetPawn()) : nullptr;
	if (!Me)
	{
		return Goal;
	}
	const int32 Team = Me->GetTeam();
	AZSFlag* Own = GetFlag(Team);
	AZSFlag* Enemy = GetFlag(1 - Team);
	if (!Own || !Enemy)
	{
		return Goal;
	}
	Goal.bValid = true;

	// Carrying: run home.
	if (Enemy->GetCarrier() == Me)
	{
		Goal.Location = Own->GetHomeLocation();
		Goal.AcceptRadius = 120.f;
		return Goal;
	}
	// Our flag is out: everyone close enough goes after it.
	if (Own->GetState() != EZSFlagState::Home && (Bot->GetBotIndex() % 3 != 0 || FVector::Dist(Me->GetActorLocation(), Own->GetFlagLocation()) < 6000.f))
	{
		Goal.Location = Own->GetFlagLocation();
		Goal.AcceptRadius = 100.f;
		return Goal;
	}
	const bool bDefender = Bot->GetBotIndex() % 3 == 0;
	if (bDefender)
	{
		Goal.Location = Own->GetHomeLocation() + FVector(FMath::Sin(Bot->GetBotIndex() * 1.7f), FMath::Cos(Bot->GetBotIndex() * 1.7f), 0.f) * 700.f;
		Goal.bHold = true;
		Goal.AcceptRadius = 400.f;
		return Goal;
	}
	// Attackers: escort a friendly carrier, otherwise go for the enemy flag.
	if (Enemy->GetState() == EZSFlagState::Carried && Enemy->GetCarrier())
	{
		Goal.Location = Enemy->GetCarrier()->GetActorLocation();
		Goal.AcceptRadius = 500.f;
		return Goal;
	}
	Goal.Location = Enemy->GetFlagLocation();
	Goal.AcceptRadius = 80.f;
	return Goal;
}
