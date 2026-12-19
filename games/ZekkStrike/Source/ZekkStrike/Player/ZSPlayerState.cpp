#include "Player/ZSPlayerState.h"
#include "Net/UnrealNetwork.h"

void AZSPlayerState::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSPlayerState, Team);
	DOREPLIFETIME(AZSPlayerState, Kills);
	DOREPLIFETIME(AZSPlayerState, Deaths);
	DOREPLIFETIME(AZSPlayerState, Assists);
	DOREPLIFETIME(AZSPlayerState, Objectives);
	DOREPLIFETIME(AZSPlayerState, Streak);
	DOREPLIFETIME(AZSPlayerState, bIsBotPlayer);
	DOREPLIFETIME(AZSPlayerState, bAliveThisRound);
}

void AZSPlayerState::CopyProperties(APlayerState* PlayerState)
{
	Super::CopyProperties(PlayerState);
	if (AZSPlayerState* Other = Cast<AZSPlayerState>(PlayerState))
	{
		Other->Team = Team;
	}
}

void AZSPlayerState::ResetStats()
{
	Kills = 0;
	Deaths = 0;
	Assists = 0;
	Objectives = 0;
	Streak = 0;
	SetScore(0.f);
}
