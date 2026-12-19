#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameMode.h"
#include "Core/ZSTypes.h"
#include "World/ZSMapGenerator.h"
#include "ZSGameMode.generated.h"

class AZSCharacter;
class AZSPlayerState;
class AZSGameState;
class AZSBotController;

/** Where a bot should go and what it should do there. */
struct FZSBotGoal
{
	bool bValid = false;
	FVector Location = FVector::ZeroVector;
	/** Hold the interact button when there (plant / defuse). */
	bool bInteract = false;
	/** Stay and guard instead of wandering on. */
	bool bHold = false;
	float AcceptRadius = 350.f;
};

/**
 * Shared rules for every mode: reads the match options from the URL, generates the map,
 * assigns teams, fills the lobby with bots, picks CoD-style spawns (away from enemies,
 * near friends), scores kills/assists/medals, runs the clock and rotates to a fresh
 * random map when the match ends. Each mode subclass adds its own objective.
 */
UCLASS()
class AZSGameMode : public AGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode();

	virtual void InitGame(const FString& MapName, const FString& Options, FString& ErrorMessage) override;
	virtual void InitGameState() override;
	virtual void StartPlay() override;
	virtual void PostLogin(APlayerController* NewPlayer) override;
	virtual void Logout(AController* Exiting) override;
	virtual void Tick(float DeltaSeconds) override;
	virtual bool ReadyToStartMatch_Implementation() override { return true; }
	virtual void HandleMatchHasStarted() override;
	virtual void RestartPlayer(AController* NewPlayer) override;
	virtual void SetPlayerDefaults(APawn* PlayerPawn) override;
	virtual bool PlayerCanRestart_Implementation(APlayerController* Player) override;
	virtual AActor* ChoosePlayerStart_Implementation(AController* Player) override { return nullptr; }

	// ---- Called by characters ----------------------------------------------------
	virtual bool CanDamage(AController* InstigatorController, AZSCharacter* Victim) const;
	virtual void OnCharacterKilled(AZSCharacter* Victim, AController* Killer, const FString& WeaponName, bool bHeadshot, const TArray<AController*>& Assisters);

	// ---- Bots ---------------------------------------------------------------------
	virtual FZSBotGoal GetBotGoal(AZSBotController* Bot) const;
	int32 GetBotDifficulty() const { return BotDifficulty; }

	// ---- Helpers -------------------------------------------------------------------
	AZSMapGenerator* GetMap() const { return Map; }
	AZSGameState* GetZSGameState() const;
	EZSMode GetModeType() const { return ModeType; }
	static int32 GetTeamOf(const AController* Controller);
	void AwardScore(AController* Controller, int32 Points, const FString& Reason);
	void Announce(EZSAnnounce Type, int32 Team, const FString& Text);
	TArray<AController*> GetAllControllers() const;

protected:
	// ---- Mode hooks ----------------------------------------------------------------
	virtual void SetupObjectives() {}
	virtual void TickObjectives(float DeltaSeconds) {}
	virtual void OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer) {}
	/** Seconds until respawn, or < 0 for no respawn (round-based modes). */
	virtual float GetRespawnDelay(AController* Controller) const { return 3.5f; }
	virtual bool ScoresTeamKills() const { return ModeType == EZSMode::TDM || ModeType == EZSMode::Duos; }
	virtual void OnTimeUp();
	virtual void CheckScoreLimit();
	/** 0/1 = spawn at that base end, -1 = dynamic spawns. */
	virtual int32 GetSpawnEnd(AController* Controller) const { return -1; }
	virtual FTransform PickSpawn(AController* Controller);

	int32 PickTeamForNewPlayer() const;
	int32 PickTeamForHuman(APlayerController* Joining) const;
	int32 CountHumans() const;
	void BalanceBots();
	AZSBotController* AddBot(int32 Team);
	void RemoveBot(AZSBotController* Bot);
	void EndMatchWithWinner(int32 Team, APlayerState* Player);
	void TravelToNextMap();
	void ScheduleRespawn(AController* Controller, float Delay);

	// Config from the URL
	EZSMode ModeType = EZSMode::TDM;
	int32 NumTeams = 2;
	int32 TeamSize = 0;
	int32 ScoreLimit = 75;
	int32 TimeLimit = 600;
	int32 LobbySize = 12;
	int32 BotDifficulty = 1;
	int32 MapSeed = 1;
	EZSMapSize MapSize = EZSMapSize::Large;

	UPROPERTY()
	TObjectPtr<AZSMapGenerator> Map;

	UPROPERTY()
	TArray<TObjectPtr<AZSBotController>> Bots;

	TMap<TWeakObjectPtr<AController>, float> RespawnQueue;
	TMap<TWeakObjectPtr<AController>, TWeakObjectPtr<AController>> LastKilledBy;
	TMap<TWeakObjectPtr<AController>, TPair<float, int32>> MultiKill;
	float ClockAccumulator = 0.f;
	float MatchStartTime = 0.f;
	bool bFirstBlood = false;
	bool bTravelScheduled = false;
	FTimerHandle TravelTimer;
	FRandomStream SpawnRng;
	int32 BotNameIndex = 0;
};
