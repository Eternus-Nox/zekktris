#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "ZSKillstreaks.generated.h"

class UPointLightComponent;
class AZSCharacter;

/**
 * Mortar Strike killstreak: red warning circles appear where enemies were standing,
 * then shells land on them a couple of seconds later. Everyone sees the warning, so
 * there is a chance to run.
 */
UCLASS(NotBlueprintable)
class AZSMortarStrike : public AActor
{
	GENERATED_BODY()

public:
	AZSMortarStrike();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void Tick(float DeltaSeconds) override;

	/** Server: queue the shells. Times are server world seconds. */
	void Init(AController* InOwner, const TArray<FVector>& InTargets, float FirstImpact, float Interval);

	static constexpr float ShellRadius = 520.f;
	static constexpr float ShellDamage = 170.f;

protected:
	UFUNCTION()
	void OnRep_Targets();
	void BuildMarkers();

	UPROPERTY(ReplicatedUsing = OnRep_Targets)
	TArray<FVector_NetQuantize> Targets;

	UPROPERTY(Replicated)
	TArray<float> ImpactTimes;

	UPROPERTY()
	TArray<TObjectPtr<USceneComponent>> Markers;

	TArray<bool> Landed;
	TWeakObjectPtr<AController> OwnerController;
};

/**
 * Attack Drone killstreak: a little gunship that circles over the enemy and fires at
 * anyone it can see for half a minute.
 */
UCLASS(NotBlueprintable)
class AZSAttackDrone : public AActor
{
	GENERATED_BODY()

public:
	AZSAttackDrone();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;

	/** Server: who owns it and where it starts circling. */
	void Init(AController* InOwner, int32 InTeam, const FVector& InCenter);

	static constexpr float Lifetime = 35.f;
	static constexpr float OrbitRadius = 2200.f;
	static constexpr float Altitude = 1600.f;
	static constexpr float Range = 7500.f;
	static constexpr float ShotInterval = 0.14f;
	static constexpr float ShotDamage = 16.f;

protected:
	AZSCharacter* FindTarget() const;
	void PickOrbitCenter();

	UFUNCTION(NetMulticast, Unreliable)
	void MulticastShot(FVector_NetQuantize From, FVector_NetQuantize To, bool bHit);

	UPROPERTY()
	TObjectPtr<USceneComponent> Body;

	UPROPERTY()
	TArray<TObjectPtr<USceneComponent>> Rotors;

	UPROPERTY()
	TObjectPtr<UPointLightComponent> Light;

	UPROPERTY(Replicated)
	int32 Team = -1;

	TWeakObjectPtr<AController> OwnerController;
	FVector OrbitCenter = FVector::ZeroVector;
	float OrbitAngle = 0.f;
	float Age = 0.f;
	float NextShot = 0.f;
	float NextRetarget = 0.f;
};
