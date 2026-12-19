#pragma once

#include "CoreMinimal.h"
#include "GameFramework/PlayerState.h"
#include "Core/ZSTypes.h"
#include "Online/ZSMigration.h"
#include "ZSPlayerState.generated.h"

UCLASS()
class AZSPlayerState : public APlayerState
{
	GENERATED_BODY()

public:
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void CopyProperties(APlayerState* PlayerState) override;

	UPROPERTY(Replicated)
	int32 Team = ZS_NO_TEAM;

	UPROPERTY(Replicated)
	int32 Kills = 0;

	UPROPERTY(Replicated)
	int32 Deaths = 0;

	UPROPERTY(Replicated)
	int32 Assists = 0;

	/** Captures, returns, plants and defuses. */
	UPROPERTY(Replicated)
	int32 Objectives = 0;

	UPROPERTY(Replicated)
	int32 Streak = 0;

	UPROPERTY(Replicated)
	bool bIsBotPlayer = false;

	/** Search & Destroy: still alive this round. */
	UPROPERTY(Replicated)
	bool bAliveThisRound = false;

	/** Perks of the class this player spawned with (bit per EZSPerk). */
	UPROPERTY(Replicated)
	uint16 PerkMask = 0;

	/** Earned killstreaks waiting to be called in (last = next to use). */
	UPROPERTY(Replicated)
	TArray<EZSKillstreak> Killstreaks;

	/** Free-for-all UAV: server world time it runs out. */
	UPROPERTY(Replicated)
	float UAVEndTime = 0.f;

	/** Gun Game: rung of the weapon ladder. */
	UPROPERTY(Replicated)
	int32 GunLevel = 0;

	/** Server only: the party this player came with ("" = solo), from the ?party= login option. */
	FString PartyId;

	bool HasPerk(EZSPerk Perk) const { return ZS::MaskHasPerk(PerkMask, Perk); }

	int32 GetScoreInt() const { return FMath::RoundToInt(GetScore()); }
	void AddScore(int32 Points) { SetScore(GetScore() + Points); }
	void ResetStats();

	/** Identifies this player across a host migration (online id, else name). */
	FString GetMigrationKey() const;
	FZSMigrationPlayer ToMigrationRecord() const;
	void ApplyMigrationRecord(const FZSMigrationPlayer& Record);
};
