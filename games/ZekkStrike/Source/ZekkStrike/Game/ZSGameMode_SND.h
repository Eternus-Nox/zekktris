#pragma once

#include "CoreMinimal.h"
#include "Game/ZSGameMode.h"
#include "ZSGameMode_SND.generated.h"

class AZSBomb;
class AZSBombSite;

/**
 * Search & Destroy: one life per round. Attackers plant the bomb at site A or B,
 * defenders stop them or defuse it. First team to 4 rounds wins; sides swap at halftime.
 */
UCLASS()
class AZSGameMode_SND : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_SND();

	virtual FZSBotGoal GetBotGoal(AZSBotController* Bot) const override;
	virtual void HandleMatchHasStarted() override;
	virtual void PostLogin(APlayerController* NewPlayer) override;

	AZSBomb* GetBomb() const { return Bomb; }

	static constexpr float PrepTime = 5.f;
	static constexpr float RoundTime = 150.f;
	static constexpr float PlantTime = 5.f;
	static constexpr float DefuseTime = 7.f;
	static constexpr float FuseTime = 45.f;
	static constexpr float RoundOverTime = 6.f;
	static constexpr int32 RoundsToWin = 4;
	static constexpr int32 SwapAfterRound = 3;

protected:
	virtual void SetupObjectives() override;
	virtual void TickObjectives(float DeltaSeconds) override;
	virtual void OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer) override;
	virtual float GetRespawnDelay(AController* Controller) const override { return -1.f; }
	virtual int32 GetSpawnEnd(AController* Controller) const override;
	virtual bool ScoresTeamKills() const override { return false; }
	virtual void OnTimeUp() override {}
	virtual void RestoreModeState(const FZSMigrationSnapshot& Snapshot) override;
	virtual void OnMigrationResumed() override;

	void StartRound();
	void EndRound(int32 WinningTeam, const FString& Reason);
	void CheckElimination();
	int32 CountAlive(int32 Team) const;
	void GiveBombToRandomAttacker();
	void TickPlanting(float Now);
	FVector GroundUnder(const FVector& Location) const;

	UPROPERTY()
	TObjectPtr<AZSBomb> Bomb;

	UPROPERTY()
	TArray<TObjectPtr<AZSBombSite>> Sites;

	TWeakObjectPtr<AZSCharacter> Interactor;
	float InteractStart = 0.f;
	TWeakObjectPtr<AController> Planter;
	int32 BotTargetSite = 0;
	bool bSidesSwapped = false;
};
