#include "FX/ZSEffects.h"
#include "Core/ZSArt.h"
#include "FX/ZSAudio.h"
#include "Components/StaticMeshComponent.h"
#include "Components/PointLightComponent.h"
#include "Engine/World.h"

namespace
{
	FActorSpawnParameters FXSpawnParams()
	{
		FActorSpawnParameters Params;
		Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		Params.ObjectFlags |= RF_Transient;
		return Params;
	}

	void NoShadows(UStaticMeshComponent* Mesh)
	{
		if (Mesh)
		{
			Mesh->SetCastShadow(false);
		}
	}
}

// ------------------------------------------------------------------ Tracer

AZSTracer::AZSTracer()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = false;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	InitialLifeSpan = 2.f;
}

void AZSTracer::Init(const FVector& Start, const FVector& End, const FLinearColor& Color)
{
	From = Start;
	Distance = FVector::Distance(Start, End);
	Dir = (End - Start).GetSafeNormal();
	SetActorLocationAndRotation(Start, FRotationMatrix::MakeFromX(Dir).Rotator());
	if (UZSArt* Art = UZSArt::Get(this))
	{
		Streak = Art->MakePart(this, RootComponent, EZSShape::Cylinder, FVector(-150.f, 0.f, 0.f), FVector(2.2f, 2.2f, 300.f), FRotator(-90.f, 0.f, 0.f), Color);
		NoShadows(Streak);
	}
}

void AZSTracer::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Travelled += DeltaSeconds * 32000.f;
	if (Travelled >= Distance || Distance < 1.f)
	{
		Destroy();
		return;
	}
	SetActorLocation(From + Dir * Travelled);
}

// ------------------------------------------------------------------ Burst

AZSBurstFX::AZSBurstFX()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = false;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	InitialLifeSpan = 4.f;
}

void AZSBurstFX::Init(const FVector& Normal, const FLinearColor& Color, int32 Count, float Speed, float Size, float Life, float Gravity)
{
	LifeTime = Life;
	GravityZ = Gravity;
	UZSArt* Art = UZSArt::Get(this);
	if (!Art)
	{
		return;
	}
	for (int32 Index = 0; Index < Count; ++Index)
	{
		FBit Bit;
		Bit.Size = Size * FMath::FRandRange(0.6f, 1.3f);
		const FLinearColor Tint = Color * FMath::FRandRange(0.75f, 1.15f);
		Bit.Mesh = Art->MakePart(this, RootComponent, EZSShape::Cube, FVector::ZeroVector, FVector(Bit.Size), FRotator(FMath::FRandRange(0.f, 360.f), FMath::FRandRange(0.f, 360.f), 0.f), Tint);
		NoShadows(Bit.Mesh);
		const FVector Direction = FMath::VRandCone(Normal, FMath::DegreesToRadians(70.f));
		Bit.Velocity = Direction * Speed * FMath::FRandRange(0.4f, 1.f);
		Bit.Spin = FRotator(FMath::FRandRange(-720.f, 720.f), FMath::FRandRange(-720.f, 720.f), 0.f);
		Bits.Add(Bit);
	}
}

void AZSBurstFX::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Age += DeltaSeconds;
	if (Age >= LifeTime)
	{
		Destroy();
		return;
	}
	const float Shrink = 1.f - FMath::Square(Age / LifeTime);
	for (FBit& Bit : Bits)
	{
		if (!Bit.Mesh)
		{
			continue;
		}
		Bit.Velocity.Z += GravityZ * DeltaSeconds;
		Bit.Velocity *= FMath::Max(0.f, 1.f - DeltaSeconds * 1.5f);
		Bit.Mesh->AddRelativeLocation(Bit.Velocity * DeltaSeconds);
		Bit.Mesh->AddRelativeRotation(Bit.Spin * DeltaSeconds);
		Bit.Mesh->SetRelativeScale3D(FVector(Bit.Size * Shrink / 100.f));
	}
}

// ------------------------------------------------------------------ Explosion

AZSExplosionFX::AZSExplosionFX()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = false;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Light = CreateDefaultSubobject<UPointLightComponent>(TEXT("Light"));
	Light->SetupAttachment(RootComponent);
	Light->SetIntensity(120000.f);
	Light->SetAttenuationRadius(2500.f);
	Light->SetLightColor(FLinearColor(1.f, 0.55f, 0.2f));
	Light->SetCastShadows(false);
	InitialLifeSpan = 3.f;
}

void AZSExplosionFX::Init(float Radius)
{
	MaxRadius = Radius;
	if (UZSArt* Art = UZSArt::Get(this))
	{
		Ball = Art->MakePart(this, RootComponent, EZSShape::Sphere, FVector::ZeroVector, FVector(10.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.45f, 0.05f));
		Core = Art->MakePart(this, RootComponent, EZSShape::Sphere, FVector::ZeroVector, FVector(10.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.9f, 0.4f));
		NoShadows(Ball);
		NoShadows(Core);
	}
}

void AZSExplosionFX::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Age += DeltaSeconds;
	const float Grow = FMath::Clamp(Age / 0.18f, 0.f, 1.f);
	const float Fade = FMath::Clamp(1.f - (Age - 0.18f) / 0.5f, 0.f, 1.f);
	if (Fade <= 0.f)
	{
		Destroy();
		return;
	}
	const float Diameter = MaxRadius * 1.2f * Grow * Fade;
	if (Ball)
	{
		Ball->SetRelativeScale3D(FVector(Diameter / 100.f));
	}
	if (Core)
	{
		Core->SetRelativeScale3D(FVector(Diameter * 0.65f / 100.f));
	}
	Light->SetIntensity(120000.f * Fade);
}

// ------------------------------------------------------------------ helpers

namespace ZSFX
{
	void Tracer(UWorld* World, const FVector& Start, const FVector& End)
	{
		if (!World || World->GetNetMode() == NM_DedicatedServer || FVector::DistSquared(Start, End) < FMath::Square(300.f))
		{
			return;
		}
		if (AZSTracer* T = World->SpawnActor<AZSTracer>(AZSTracer::StaticClass(), FTransform(Start), FXSpawnParams()))
		{
			T->Init(Start, End, FLinearColor(1.f, 0.85f, 0.35f));
		}
	}

	void Impact(UWorld* World, const FVector& Location, const FVector& Normal, bool bFlesh, bool bHead)
	{
		if (!World || World->GetNetMode() == NM_DedicatedServer)
		{
			return;
		}
		if (AZSBurstFX* B = World->SpawnActor<AZSBurstFX>(AZSBurstFX::StaticClass(), FTransform(Location), FXSpawnParams()))
		{
			const FLinearColor Color = bFlesh ? (bHead ? FLinearColor(1.f, 0.9f, 0.2f) : FLinearColor(0.9f, 0.15f, 0.1f)) : FLinearColor(0.35f, 0.32f, 0.28f);
			B->Init(Normal, Color, bFlesh ? 6 : 5, bFlesh ? 350.f : 500.f, bFlesh ? 5.f : 4.f, 0.4f, -1200.f);
		}
	}

	void Eliminated(UWorld* World, const FVector& Location, const FLinearColor& Color)
	{
		if (!World || World->GetNetMode() == NM_DedicatedServer)
		{
			return;
		}
		if (AZSBurstFX* B = World->SpawnActor<AZSBurstFX>(AZSBurstFX::StaticClass(), FTransform(Location), FXSpawnParams()))
		{
			B->Init(FVector::UpVector, Color, 26, 650.f, 14.f, 1.3f, -900.f);
		}
		if (AZSBurstFX* B = World->SpawnActor<AZSBurstFX>(AZSBurstFX::StaticClass(), FTransform(Location), FXSpawnParams()))
		{
			B->Init(FVector::UpVector, FLinearColor(1.f, 1.f, 1.f), 10, 400.f, 8.f, 1.f, -200.f);
		}
	}

	void Explosion(UWorld* World, const FVector& Location, float Radius)
	{
		if (!World || World->GetNetMode() == NM_DedicatedServer)
		{
			return;
		}
		if (AZSExplosionFX* E = World->SpawnActor<AZSExplosionFX>(AZSExplosionFX::StaticClass(), FTransform(Location), FXSpawnParams()))
		{
			E->Init(Radius);
		}
		if (AZSBurstFX* B = World->SpawnActor<AZSBurstFX>(AZSBurstFX::StaticClass(), FTransform(Location), FXSpawnParams()))
		{
			B->Init(FVector::UpVector, FLinearColor(0.25f, 0.22f, 0.2f), 18, 1400.f, 18.f, 1.4f, -1500.f);
		}
		ZSAudio::PlayExplosion(World, Location);
	}
}
