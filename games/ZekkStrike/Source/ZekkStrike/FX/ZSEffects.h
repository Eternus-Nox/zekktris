#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "ZSEffects.generated.h"

class UStaticMeshComponent;
class UPointLightComponent;

/** A bright streak that flies from the muzzle to the impact point. Local only. */
UCLASS(NotBlueprintable)
class AZSTracer : public AActor
{
	GENERATED_BODY()

public:
	AZSTracer();
	void Init(const FVector& Start, const FVector& End, const FLinearColor& Color);
	virtual void Tick(float DeltaSeconds) override;

private:
	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> Streak;

	FVector From;
	FVector Dir;
	float Distance = 0.f;
	float Travelled = 0.f;
};

/** A burst of little cubes: bullet impacts, eliminations, explosions debris. Local only. */
UCLASS(NotBlueprintable)
class AZSBurstFX : public AActor
{
	GENERATED_BODY()

public:
	AZSBurstFX();
	void Init(const FVector& Normal, const FLinearColor& Color, int32 Count, float Speed, float Size, float Life, float Gravity);
	virtual void Tick(float DeltaSeconds) override;

private:
	struct FBit
	{
		TObjectPtr<UStaticMeshComponent> Mesh;
		FVector Velocity;
		FRotator Spin;
		float Size;
	};
	TArray<FBit> Bits;
	float Age = 0.f;
	float LifeTime = 0.5f;
	float GravityZ = -980.f;
};

/** Expanding fireball with a flash of light. Local only. */
UCLASS(NotBlueprintable)
class AZSExplosionFX : public AActor
{
	GENERATED_BODY()

public:
	AZSExplosionFX();
	void Init(float Radius);
	virtual void Tick(float DeltaSeconds) override;

private:
	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> Ball;

	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> Core;

	UPROPERTY()
	TObjectPtr<UPointLightComponent> Light;

	float Age = 0.f;
	float MaxRadius = 500.f;
};

namespace ZSFX
{
	void Tracer(UWorld* World, const FVector& Start, const FVector& End);
	void Impact(UWorld* World, const FVector& Location, const FVector& Normal, bool bFlesh, bool bHead);
	void Eliminated(UWorld* World, const FVector& Location, const FLinearColor& Color);
	void Explosion(UWorld* World, const FVector& Location, float Radius);
}
