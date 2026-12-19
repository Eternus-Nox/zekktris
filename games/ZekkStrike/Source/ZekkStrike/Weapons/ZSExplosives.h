#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "ZSExplosives.generated.h"

class USphereComponent;
class UProjectileMovementComponent;

namespace ZSExplosive
{
	/**
	 * Server: radial damage with line of sight, falling off from MaxDamage at the centre
	 * to MinDamage at the edge. Used by frags, launchers and the mortar strike.
	 */
	void Detonate(UWorld* World, const FVector& Center, float Radius, float MaxDamage, float MinDamage,
		AController* InstigatorController, AActor* Causer, const FString& WeaponName);
}

/** A launcher round: flies straight (rocket) or arcs (grenade launcher), explodes on impact. */
UCLASS(NotBlueprintable)
class AZSRocket : public AActor
{
	GENERATED_BODY()

public:
	AZSRocket();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;

	/** Server, right after spawning. */
	void Launch(const FVector& Direction, float Speed, float GravityScale, float InRadius, float InDamage, const FString& InWeaponName);

	static constexpr float MaxLifetime = 6.f;

protected:
	UFUNCTION()
	void OnHit(UPrimitiveComponent* HitComponent, AActor* OtherActor, UPrimitiveComponent* OtherComp, FVector NormalImpulse, const FHitResult& Hit);

	void Explode(const FVector& Location);

	UFUNCTION(NetMulticast, Reliable)
	void MulticastExplode(FVector_NetQuantize Location, float InRadius);

	UPROPERTY()
	TObjectPtr<USphereComponent> Collision;

	UPROPERTY()
	TObjectPtr<UProjectileMovementComponent> Movement;

	UPROPERTY()
	TObjectPtr<USceneComponent> Visual;

	/** Grenade-launcher rounds are drawn as balls, rockets with fins. */
	UPROPERTY(Replicated)
	bool bArcing = false;

	float Radius = 400.f;
	float Damage = 150.f;
	FString WeaponName;
	float Age = 0.f;
	float SmokeTimer = 0.f;
	bool bExploded = false;
};
