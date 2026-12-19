#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "ZSGrenade.generated.h"

class USphereComponent;
class UProjectileMovementComponent;
class UStaticMeshComponent;

/** Bouncy frag grenade: cooks for a fixed fuse, then deals radial damage on the server. */
UCLASS(NotBlueprintable)
class AZSGrenade : public AActor
{
	GENERATED_BODY()

public:
	AZSGrenade();

	void Launch(const FVector& Velocity);
	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;

	static constexpr float Fuse = 2.4f;
	static constexpr float Radius = 650.f;
	static constexpr float MaxDamage = 160.f;

protected:
	void Explode();

	UFUNCTION(NetMulticast, Reliable)
	void MulticastExplode(FVector_NetQuantize Location);

	UPROPERTY()
	TObjectPtr<USphereComponent> Collision;

	UPROPERTY()
	TObjectPtr<UProjectileMovementComponent> Movement;

	UPROPERTY()
	TObjectPtr<USceneComponent> Visual;

	float Age = 0.f;
	bool bExploded = false;
};
