#include "Game/ZSGameState.h"
#include "Player/ZSPlayerState.h"
#include "FX/ZSAudio.h"
#include "Net/UnrealNetwork.h"
#include "Engine/World.h"

void AZSGameState::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSGameState, Mode);
	DOREPLIFETIME(AZSGameState, NumTeams);
	DOREPLIFETIME(AZSGameState, TeamScores);
	DOREPLIFETIME(AZSGameState, ScoreLimit);
	DOREPLIFETIME(AZSGameState, TimeRemaining);
	DOREPLIFETIME(AZSGameState, WinningTeam);
	DOREPLIFETIME(AZSGameState, WinningPlayer);
	DOREPLIFETIME(AZSGameState, HostName);
	DOREPLIFETIME(AZSGameState, RoundPhase);
	DOREPLIFETIME(AZSGameState, Round);
	DOREPLIFETIME(AZSGameState, AttackingTeam);
	DOREPLIFETIME(AZSGameState, PhaseEndTime);
}

void AZSGameState::MulticastKillFeed_Implementation(const FZSKillFeedEntry& Entry)
{
	FZSKillFeedEntry Local = Entry;
	Local.LocalTime = GetWorld()->GetTimeSeconds();
	KillFeed.Insert(Local, 0);
	if (KillFeed.Num() > 6)
	{
		KillFeed.SetNum(6);
	}
}

void AZSGameState::MulticastAnnounce_Implementation(EZSAnnounce Type, int32 Team, const FString& Text)
{
	FZSAnnouncement A;
	A.Type = Type;
	A.Team = Team;
	A.Text = Text;
	A.LocalTime = GetWorld()->GetTimeSeconds();
	Announcements.Add(A);
	if (Announcements.Num() > 4)
	{
		Announcements.RemoveAt(0);
	}
	if (Type != EZSAnnounce::Message)
	{
		ZSAudio::PlayAnnouncerTone(this, true);
	}
}

bool AZSGameState::IsGameplayFrozen() const
{
	if (HasMatchEnded() || WinningTeam != -2 || WinningPlayer != nullptr)
	{
		return true;
	}
	return RoundPhase == EZSRoundPhase::Prep;
}

float AZSGameState::GetPhaseSecondsLeft() const
{
	return FMath::Max(0.f, PhaseEndTime - GetServerWorldTimeSeconds());
}

TArray<AZSPlayerState*> AZSGameState::GetTeamPlayers(int32 Team) const
{
	TArray<AZSPlayerState*> Out;
	for (APlayerState* PS : PlayerArray)
	{
		AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS);
		if (ZPS && ZPS->Team == Team)
		{
			Out.Add(ZPS);
		}
	}
	return Out;
}

TArray<AZSPlayerState*> AZSGameState::GetSortedPlayers() const
{
	TArray<AZSPlayerState*> Out;
	for (APlayerState* PS : PlayerArray)
	{
		if (AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS))
		{
			Out.Add(ZPS);
		}
	}
	Out.Sort([](const AZSPlayerState& A, const AZSPlayerState& B)
	{
		if (A.Team != B.Team)
		{
			return A.Team < B.Team;
		}
		return A.GetScore() > B.GetScore();
	});
	return Out;
}

bool AZSGameState::AreEnemies(const APlayerState* A, const APlayerState* B) const
{
	const AZSPlayerState* ZA = Cast<AZSPlayerState>(A);
	const AZSPlayerState* ZB = Cast<AZSPlayerState>(B);
	if (!ZA || !ZB || ZA == ZB)
	{
		return false;
	}
	if (NumTeams == 0)
	{
		return true;
	}
	return ZA->Team != ZB->Team;
}
