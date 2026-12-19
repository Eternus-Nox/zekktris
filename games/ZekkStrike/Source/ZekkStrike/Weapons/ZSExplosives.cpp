#include "Weapons/ZSExplosives.h"
#include "Core/ZSArt.h"
#include "Core/ZSTypes.h"
#include "FX/ZSEffects.h"
#include "Player/ZSCharacter.h"
#include "Components/SphereComponent.h"
#include "Components/StaticMeshComponent.h"
#include "GameFramework/ProjectileMovementComponent.h"
#include "Net/UnrealNetwork.h"
#include "EngineUtils.h"
#include "Engine/World.h"

namespace ZSExplosive
{
	void Detonate(UWorld* World, const FVector& Center, float Radius, float MaxDamage, float MinDamage,
		AController* InstigatorController, AActor* Causer, const FString& WeaponName)
	{
		if (!World || Radius <= 0.f)
		{
			return;
		}
		// Collect first: damage can kill and destroy characters while iterating.
		TArray<TPair<AZSCharacter*, float>> Hits;
		for (TActorIterator<AZSCharacter> It(World); It; ++It)
		{
			AZSCharacter* Victim = *It;
			if (!Victim->IsAlive())
			{
				continue;
			}
			const FVector Target = Victim->GetActorLocation();
			const float Distance = FVector::Distance(Center, Target);
			if (Distance > Radius)
			{
				continue;
			}
			FHitResult Hit;
			FCollisionQueryParams Params(SCENE_QUERY_STAT(ZSExplosionLOS), false, Causer);
			Params.AddIgnoredActor(Victim);
			if (World->LineTraceSingleByChannel(Hit, Center, Target, ECC_Visibility, Params))
			{
				continue; // something solid in between
			}
			const float Inner = Radius * 0.2f;
			const float Falloff = 1.f - FMath::Clamp((Distance - Inner) / FMath::Max(Radius - Inner, 1.f), 0.f, 1.f);
			Hits.Emplace(Victim, FMath::Lerp(MinDamage, MaxDamage, Falloff));
		}
		for (const TPair<AZSCharacter*, float>& Pair : Hits)
		{
			if (IsValid(Pair.Key))
			{
				Pair.Key->ApplyDamageFrom(Pair.Value, InstigatorController, Causer, false, Center, WeaponName);
			}
		}
	}
}

AZSRocket::AZSRocket()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	SetReplicatingMovement(true);
	Tags.Add(ZS::ExplosiveTag());

	Collision = CreateDefaultSubobject<USphereComponent>(TEXT("Collision"));
	Collision->InitSphereRadius(9.f);
	Collision->SetCollisionProfileName(TEXT("BlockAllDynamic"));
	Collision->SetCollisionResponseToChannel(ZS_TRACE_WEAPON, ECR_Ignore);
	Collision->SetNotifyRigidBodyCollision(true);
	RootComponent = Collision;

	Visual = CreateDefaultSubobject<USceneComponent>(TEXT("Visual"));
	Visual->SetupAttachment(Collision);

	Movement = CreateDefaultSubobject<UProjectileMovementComponent>(TEXT("Movement"));
	Movement->UpdatedComponent = Collision;
	Movement->bShouldBounce = false;
	Movement->ProjectileGravityScale = 0.f;
	Movement->InitialSpeed = 0.f;
	Movement->MaxSpeed = 8000.f;
	Movement->bRotationFollowsVelocity = true;
}

void AZSRocket::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSRocket, bArcing);
}

void AZSRocket::BeginPlay()
{
	Super::BeginPlay();
	if (AActor* Shooter = GetInstigator())
	{
		Collision->IgnoreActorWhenMoving(Shooter, true);
	}
	if (HasAuthority())
	{
		Collision->OnComponentHit.AddDynamic(this, &AZSRocket::OnHit);
	}
	if (UZSArt* Art = UZSArt::Get(this))
	{
		if (bArcing)
		{
			Art->MakePart(this, Visual, EZSShape::Sphere, FVector::ZeroVector, FVector(10.f), FRotator::ZeroRotator, FLinearColor(0.35f, 0.4f, 0.2f));
			Art->MakePart(this, Visual, EZSShape::Cylinder, FVector(-3.f, 0.f, 0.f), FVector(10.5f, 10.5f, 3.f), FRotator(90.f, 0.f, 0.f), FLinearColor(0.9f, 0.75f, 0.1f));
		}
		else
		{
			Art->MakePart(this, Visual, EZSShape::Cylinder, FVector::ZeroVector, FVector(7.f, 7.f, 34.f), FRotator(90.f, 0.f, 0.f), FLinearColor(0.35f, 0.4f, 0.2f));
			Art->MakePart(this, Visual, EZSShape::Cone, FVector(21.f, 0.f, 0.f), FVector(7.f, 7.f, 9.f), FRotator(-90.f, 0.f, 0.f), FLinearColor(0.85f, 0.15f, 0.1f));
			for (int32 Fin = 0; Fin < 4; ++Fin)
			{
				Art->MakePart(this, Visual, EZSShape::Cube, FVector(-15.f, 0.f, 0.f), FVector(6.f, 0.8f, 12.f), FRotator(0.f, 0.f, Fin * 45.f), FLinearColor(0.2f, 0.2f, 0.22f));
			}
		}
	}
}

void AZSRocket::Launch(const FVector& Direction, float Speed, float GravityScale, float InRadius, float InDamage, const FString& InWeaponName)
{
	Radius = InRadius;
	Damage = InDamage;
	WeaponName = InWeaponName;
	bArcing = GravityScale > 0.f;
	Movement->ProjectileGravityScale = GravityScale;
	Movement->Velocity = Direction.GetSafeNormal() * Speed;
}

void AZSRocket::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Age += DeltaSeconds;
	if (bExploded)
	{
		return;
	}
	// A little smoke trail behind rockets.
	SmokeTimer -= DeltaSeconds;
	if (!bArcing && SmokeTimer <= 0.f && GetNetMode() != NM_DedicatedServer)
	{
		SmokeTimer = 0.08f;
		ZSFX::Impact(GetWorld(), GetActorLocation() - GetActorForwardVector() * 25.f, -GetActorForwardVector(), false, false);
	}
	if (HasAuthority() && Age >= MaxLifetime)
	{
		Explode(GetActorLocation());
	}
}

void AZSRocket::OnHit(UPrimitiveComponent* HitComponent, AActor* OtherActor, UPrimitiveComponent* OtherComp, FVector NormalImpulse, const FHitResult& Hit)
{
	if (!bExploded && OtherActor != GetInstigator())
	{
		// Back off the surface a touch so the blast is not hidden behind it.
		Explode(Hit.ImpactPoint + Hit.ImpactNormal * 20.f);
	}
}

void AZSRocket::Explode(const FVector& Location)
{
	if (bExploded)
	{
		return;
	}
	bExploded = true;
	ZSExplosive::Detonate(GetWorld(), Location, Radius, Damage, Damage * 0.15f, GetInstigatorController(), this, WeaponName);
	MulticastExplode(Location, Radius);
	Movement->StopMovementImmediately();
	SetActorHiddenInGame(true);
	SetActorEnableCollision(false);
	SetLifeSpan(0.3f);
}

void AZSRocket::MulticastExplode_Implementation(FVector_NetQuantize Location, float InRadius)
{
	bExploded = true;
	SetActorHiddenInGame(true);
	ZSFX::Explosion(GetWorld(), Location, InRadius * 0.6f);
}
