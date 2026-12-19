#pragma once

#include "CoreMinimal.h"
#include "AIController.h"
#include "Core/ZSTypes.h"
#include "Game/ZSGameMode.h"
#include "ZSBotController.generated.h"

class AZSCharacter;

/**
 * Server-side bot. Drives the same character API as a player (move input, control
 * rotation, trigger, ADS, reload, sprint, interact), so bots obey the exact same
 * gunplay rules. No navmesh is needed: bots steer with short traces and hop over
 * small obstacles, and the game mode hands them objective goals.
 */
UCLASS()
class AZSBotController : public AAIController
{
	GENERATED_BODY()

public:
	AZSBotController();

	void InitBot(int32 InDifficulty, const FZSLoadout& InLoadout);
	const FZSLoadout& GetLoadout() const { return Loadout; }
	int32 GetBotIndex() const { return BotIndex; }

	virtual void Tick(float DeltaSeconds) override;
	virtual void OnPossess(APawn* InPawn) override;
	virtual void OnUnPossess() override;

private:
	AZSCharacter* GetBody() const;
	void UpdatePerception(float Now);
	void UpdateGoal(float Now);
	void UpdateMovement(float DeltaSeconds, float Now);
	void UpdateAim(float DeltaSeconds, float Now);
	void UpdateCombat(float Now);
	FVector ChooseWanderPoint();
	FVector SteerDirection(const FVector& Desired) const;
	bool IsVisible(const AZSCharacter* Other) const;
	void SetSprint(bool bOn);
	void SetInteract(bool bOn);
	void SetAim(bool bOn);
	void SetTrigger(bool bOn);

	FZSLoadout Loadout;
	int32 Difficulty = 1;
	int32 BotIndex = 0;

	// Skill
	float ReactionTime = 0.4f;
	float AimSpeed = 260.f;
	float AimErrorDeg = 2.4f;
	float VisionRange = 9000.f;
	float VisionCos = 0.35f;
	float HeadChance = 0.15f;

	// Perception
	TWeakObjectPtr<AZSCharacter> Target;
	bool bTargetVisible = false;
	float TargetReactTime = 0.f;
	FVector LastSeenLocation = FVector::ZeroVector;
	float LastSeenTime = -100.f;
	float NextPerception = 0.f;
	bool bAimHead = false;

	// Goals & movement
	FZSBotGoal Goal;
	FVector WanderPoint = FVector::ZeroVector;
	bool bHasWander = false;
	float NextGoalUpdate = 0.f;
	FVector LastPosition = FVector::ZeroVector;
	float StuckTimer = 0.f;
	float DetourUntil = 0.f;
	FVector DetourDir = FVector::ZeroVector;
	float StrafeSign = 1.f;
	float NextStrafeFlip = 0.f;
	float HoldLookYaw = 0.f;
	float NextHoldLook = 0.f;

	// Aim
	FRotator AimNoise = FRotator::ZeroRotator;
	FRotator AimNoiseTarget = FRotator::ZeroRotator;
	float NextNoise = 0.f;
	bool bTriggerDown = false;
	bool bSprinting = false;
	bool bInteracting = false;
	bool bAiming = false;
	float NextSwitch = 0.f;
	float NextGrenade = 0.f;

	FRandomStream Rng;
	static int32 NextBotIndex;
};
