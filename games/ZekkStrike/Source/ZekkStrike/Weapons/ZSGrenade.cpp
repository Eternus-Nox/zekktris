#include "Weapons/ZSGrenade.h"
#include "Core/ZSArt.h"
#include "Core/ZSTypes.h"
#include "FX/ZSEffects.h"
#include "Player/ZSCharacter.h"
#include "Components/SphereComponent.h"
#include "Components/StaticMeshComponent.h"
#include "GameFramework/ProjectileMovementComponent.h"
#include "EngineUtils.h"
#include "Engine/World.h"

AZSGrenade::AZSGrenade()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	SetReplicatingMovement(true);
	Tags.Add(ZS::ExplosiveTag());

	Collision = CreateDefaultSubobject<USphereComponent>(TEXT("Collision"));
	Collision->InitSphereRadius(7.f);
	Collision->SetCollisionProfileName(TEXT("BlockAllDynamic"));
	Collision->SetCollisionResponseToChannel(ECC_Pawn, ECR_Ignore);
	Collision->SetCollisionResponseToChannel(ZS_TRACE_WEAPON, ECR_Ignore);
	RootComponent = Collision;

	Visual = CreateDefaultSubobject<USceneComponent>(TEXT("Visual"));
	Visual->SetupAttachment(Collision);

	Movement = CreateDefaultSubobject<UProjectileMovementComponent>(TEXT("Movement"));
	Movement->UpdatedComponent = Collision;
	Movement->bShouldBounce = true;
	Movement->Bounciness = 0.35f;
	Movement->Friction = 0.4f;
	Movement->ProjectileGravityScale = 1.f;
	Movement->InitialSpeed = 0.f;
	Movement->MaxSpeed = 4000.f;
	Movement->bRotationFollowsVelocity = false;
}

void AZSGrenade::BeginPlay()
{
	Super::BeginPlay();
	if (UZSArt* Art = UZSArt::Get(this))
	{
		Art->MakePart(this, Visual, EZSShape::Sphere, FVector::ZeroVector, FVector(13.f, 13.f, 15.f), FRotator::ZeroRotator, FLinearColor(0.2f, 0.55f, 0.15f));
		Art->MakePart(this, Visual, EZSShape::Cylinder, FVector(0.f, 0.f, 8.f), FVector(5.f, 5.f, 4.f), FRotator::ZeroRotator, FLinearColor(0.1f, 0.1f, 0.1f));
		Art->MakePart(this, Visual, EZSShape::Cube, FVector(3.f, 0.f, 8.f), FVector(6.f, 1.f, 1.f), FRotator::ZeroRotator, FLinearColor(0.8f, 0.7f, 0.1f));
	}
}

void AZSGrenade::Launch(const FVector& Velocity)
{
	Movement->Velocity = Velocity;
}

void AZSGrenade::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Age += DeltaSeconds;
	Visual->AddLocalRotation(FRotator(-Movement->Velocity.Size() * DeltaSeconds * 0.4f, 0.f, 0.f));
	if (HasAuthority() && !bExploded && Age >= Fuse)
	{
		Explode();
	}
}

void AZSGrenade::Explode()
{
	bExploded = true;
	const FVector Center = GetActorLocation() + FVector(0.f, 0.f, 20.f);
	AController* InstigatorController = GetInstigatorController();
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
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
		FCollisionQueryParams Params(SCENE_QUERY_STAT(GrenadeLOS), false, this);
		Params.AddIgnoredActor(Victim);
		if (GetWorld()->LineTraceSingleByChannel(Hit, Center, Target, ECC_Visibility, Params))
		{
			continue; // something solid between
		}
		const float Falloff = 1.f - FMath::Clamp((Distance - 120.f) / (Radius - 120.f), 0.f, 1.f);
		const float Damage = FMath::Lerp(15.f, MaxDamage, Falloff);
		Victim->ApplyDamageFrom(Damage, InstigatorController, this, false, Center, TEXT("Frag"));
	}
	MulticastExplode(Center);
	SetLifeSpan(0.2f);
	SetActorHiddenInGame(true);
	Movement->StopMovementImmediately();
}

void AZSGrenade::MulticastExplode_Implementation(FVector_NetQuantize Location)
{
	ZSFX::Explosion(GetWorld(), Location, Radius * 0.6f);
}
