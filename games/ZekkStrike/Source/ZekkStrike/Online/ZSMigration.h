#pragma once

#include "CoreMinimal.h"
#include "Core/ZSTypes.h"
#include "ZSMigration.generated.h"

/** One player's standing in the match, carried over to the new host. */
USTRUCT()
struct FZSMigrationPlayer
{
	GENERATED_BODY()

	/** Online id (or "name:" / "bot:" + name when there is none). */
	UPROPERTY()
	FString Key;

	UPROPERTY()
	FString Name;

	UPROPERTY()
	bool bBot = false;

	UPROPERTY()
	int32 Team = ZS_NO_TEAM;

	UPROPERTY()
	int32 Score = 0;

	UPROPERTY()
	int32 Kills = 0;

	UPROPERTY()
	int32 Deaths = 0;

	UPROPERTY()
	int32 Assists = 0;

	UPROPERTY()
	int32 Objectives = 0;

	UPROPERTY()
	int32 Streak = 0;

	UPROPERTY()
	int32 GunLevel = 0;
};

/**
 * Everything needed to carry on a match on another player's PC. Every client keeps a
 * fresh copy of this (built once a second from replicated state), so when the host
 * disappears there is nothing left to ask them for.
 */
USTRUCT()
struct FZSMigrationSnapshot
{
	GENERATED_BODY()

	UPROPERTY()
	bool bValid = false;

	/** The match being migrated; the new host advertises it so the others can find it. */
	UPROPERTY()
	FString MigrationId;

	/** Our own key, to find our place in the successor list. */
	UPROPERTY()
	FString LocalKey;

	/** Who takes over, best connection first (the old host is not in it). */
	UPROPERTY()
	TArray<FString> Successors;

	UPROPERTY()
	FZSMatchSettings Settings;

	UPROPERTY()
	int32 Seed = 0;

	UPROPERTY()
	int32 TimeRemaining = 0;

	UPROPERTY()
	TArray<int32> TeamScores;

	// Search & Destroy
	UPROPERTY()
	int32 Round = 0;

	UPROPERTY()
	int32 AttackingTeam = 0;

	UPROPERTY()
	bool bRoundOver = false;

	UPROPERTY()
	TArray<FZSMigrationPlayer> Players;

	/**
	 * Not a migration but a party starting a fresh match: same machinery (elected host
	 * goes first, the rest find it by id), but nothing to restore except the teams.
	 */
	UPROPERTY()
	bool bPartyLaunch = false;

	/** Private match: hidden from quickplay, only the party plays (plus bots). */
	UPROPERTY()
	bool bPrivate = false;

	/** FPlatformTime::Seconds() when captured; stale snapshots are not used. */
	double CaptureTime = 0.0;

	int32 GetSuccessorIndex() const
	{
		const int32 Index = Successors.IndexOfByKey(LocalKey);
		return Index == INDEX_NONE ? Successors.Num() : Index;
	}
};
