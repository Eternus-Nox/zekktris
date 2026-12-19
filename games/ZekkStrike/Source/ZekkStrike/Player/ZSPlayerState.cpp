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
	DOREPLIFETIME(AZSPlayerState, PerkMask);
	DOREPLIFETIME(AZSPlayerState, Killstreaks);
	DOREPLIFETIME(AZSPlayerState, UAVEndTime);
	DOREPLIFETIME(AZSPlayerState, GunLevel);
}

void AZSPlayerState::CopyProperties(APlayerState* PlayerState)
{
	Super::CopyProperties(PlayerState);
	if (AZSPlayerState* Other = Cast<AZSPlayerState>(PlayerState))
	{
		Other->Team = Team;
		Other->PartyId = PartyId;
	}
}

void AZSPlayerState::ResetStats()
{
	Kills = 0;
	Deaths = 0;
	Assists = 0;
	Objectives = 0;
	Streak = 0;
	GunLevel = 0;
	Killstreaks.Reset();
	SetScore(0.f);
}

FString AZSPlayerState::GetMigrationKey() const
{
	if (bIsBotPlayer)
	{
		return TEXT("bot:") + GetPlayerName();
	}
	const FUniqueNetIdRepl& Id = GetUniqueId();
	return Id.IsValid() ? Id.ToString() : TEXT("name:") + GetPlayerName();
}

FZSMigrationPlayer AZSPlayerState::ToMigrationRecord() const
{
	FZSMigrationPlayer R;
	R.Key = GetMigrationKey();
	R.Name = GetPlayerName();
	R.bBot = bIsBotPlayer;
	R.Team = Team;
	R.Score = GetScoreInt();
	R.Kills = Kills;
	R.Deaths = Deaths;
	R.Assists = Assists;
	R.Objectives = Objectives;
	R.Streak = Streak;
	R.GunLevel = GunLevel;
	return R;
}

void AZSPlayerState::ApplyMigrationRecord(const FZSMigrationPlayer& Record)
{
	Team = Record.Team;
	SetScore(static_cast<float>(Record.Score));
	Kills = Record.Kills;
	Deaths = Record.Deaths;
	Assists = Record.Assists;
	Objectives = Record.Objectives;
	Streak = Record.Streak;
	GunLevel = Record.GunLevel;
	if (bIsBotPlayer && !Record.Name.IsEmpty())
	{
		SetPlayerName(Record.Name);
	}
}
