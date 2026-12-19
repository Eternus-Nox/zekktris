#pragma once

#include "CoreMinimal.h"
#include "GameFramework/PlayerState.h"
#include "Core/ZSTypes.h"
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

	int32 GetScoreInt() const { return FMath::RoundToInt(GetScore()); }
	void AddScore(int32 Points) { SetScore(GetScore() + Points); }
	void ResetStats();
};
