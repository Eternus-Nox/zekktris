#include "Game/ZSKillstreaks.h"
#include "Game/ZSGameState.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "Weapons/ZSExplosives.h"
#include "World/ZSMapGenerator.h"
#include "Core/ZSArt.h"
#include "Core/ZSTypes.h"
#include "FX/ZSEffects.h"
#include "FX/ZSAudio.h"
#include "Components/PointLightComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Net/UnrealNetwork.h"
#include "EngineUtils.h"
#include "Engine/World.h"

namespace
{
	float ServerNow(const UWorld* World)
	{
		const AZSGameState* GS = World ? World->GetGameState<AZSGameState>() : nullptr;
		return GS ? GS->GetServerWorldTimeSeconds() : (World ? World->GetTimeSeconds() : 0.f);
	}
}

// =============================================================================== mortar

AZSMortarStrike::AZSMortarStrike()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	Tags.Add(ZS::ExplosiveTag());
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
}

void AZSMortarStrike::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSMortarStrike, Targets);
	DOREPLIFETIME(AZSMortarStrike, ImpactTimes);
}

void AZSMortarStrike::Init(AController* InOwner, const TArray<FVector>& InTargets, float FirstImpact, float Interval)
{
	OwnerController = InOwner;
	Targets.Reset();
	ImpactTimes.Reset();
	for (int32 Index = 0; Index < InTargets.Num(); ++Index)
	{
		Targets.Add(InTargets[Index]);
		ImpactTimes.Add(FirstImpact + Interval * Index);
	}
	BuildMarkers();
	SetLifeSpan(FMath::Max(1.f, FirstImpact + Interval * InTargets.Num() - ServerNow(GetWorld()) + 2.f));
}

void AZSMortarStrike::OnRep_Targets()
{
	BuildMarkers();
}

void AZSMortarStrike::BuildMarkers()
{
	Landed.Init(false, Targets.Num());
	if (GetNetMode() == NM_DedicatedServer)
	{
		return;
	}
	for (USceneComponent* Marker : Markers)
	{
		if (Marker)
		{
			Marker->DestroyComponent();
		}
	}
	Markers.Reset();
	UZSArt* Art = UZSArt::Get(this);
	if (!Art)
	{
		return;
	}
	// A flat red disc and a glowing column on every impact point.
	for (const FVector_NetQuantize& Target : Targets)
	{
		USceneComponent* Marker = NewObject<USceneComponent>(this);
		Marker->SetupAttachment(RootComponent);
		Marker->RegisterComponent();
		Marker->SetWorldLocation(Target);
		Art->MakePart(this, Marker, EZSShape::Cylinder, FVector(0.f, 0.f, 3.f), FVector(ShellRadius * 2.f, ShellRadius * 2.f, 4.f), FRotator::ZeroRotator, FLinearColor(0.9f, 0.08f, 0.05f, 1.f));
		Art->MakePart(this, Marker, EZSShape::Cylinder, FVector(0.f, 0.f, 6.f), FVector(ShellRadius * 1.6f, ShellRadius * 1.6f, 4.f), FRotator::ZeroRotator, FLinearColor(0.25f, 0.02f, 0.02f, 1.f));
		Art->MakePart(this, Marker, EZSShape::Cylinder, FVector(0.f, 0.f, 600.f), FVector(30.f, 30.f, 1200.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.2f, 0.1f, 1.f));
		Markers.Add(Marker);
	}
}

void AZSMortarStrike::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	const float Now = ServerNow(GetWorld());
	for (int32 Index = 0; Index < Targets.Num() && Index < ImpactTimes.Num(); ++Index)
	{
		if (!Landed.IsValidIndex(Index) || Landed[Index] || Now < ImpactTimes[Index])
		{
			continue;
		}
		Landed[Index] = true;
		const FVector Location = Targets[Index];
		if (HasAuthority())
		{
			ZSExplosive::Detonate(GetWorld(), Location + FVector(0.f, 0.f, 40.f), ShellRadius, ShellDamage, 20.f, OwnerController.Get(), this, TEXT("Mortar Strike"));
		}
		if (GetNetMode() != NM_DedicatedServer)
		{
			ZSFX::Explosion(GetWorld(), Location + FVector(0.f, 0.f, 40.f), ShellRadius * 0.7f);
			if (Markers.IsValidIndex(Index) && Markers[Index])
			{
				Markers[Index]->SetVisibility(false, true);
			}
		}
	}
}

// =============================================================================== drone

AZSAttackDrone::AZSAttackDrone()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	SetReplicatingMovement(true);
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Body = CreateDefaultSubobject<USceneComponent>(TEXT("Body"));
	Body->SetupAttachment(RootComponent);
	Light = CreateDefaultSubobject<UPointLightComponent>(TEXT("Light"));
	Light->SetupAttachment(Body);
	Light->SetRelativeLocation(FVector(0.f, 0.f, -60.f));
	Light->SetIntensity(20000.f);
	Light->SetAttenuationRadius(900.f);
	Light->SetCastShadows(false);
}

void AZSAttackDrone::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSAttackDrone, Team);
}

void AZSAttackDrone::BeginPlay()
{
	Super::BeginPlay();
	SetLifeSpan(Lifetime);
	Light->SetLightColor(ZS::TeamColor(Team));
	UZSArt* Art = UZSArt::Get(this);
	if (!Art)
	{
		return;
	}
	const FLinearColor Hull(0.22f, 0.24f, 0.28f);
	const FLinearColor Accent = ZS::TeamColor(Team);
	Art->MakePart(this, Body, EZSShape::Sphere, FVector::ZeroVector, FVector(160.f, 110.f, 70.f), FRotator::ZeroRotator, Hull);
	Art->MakePart(this, Body, EZSShape::Sphere, FVector(55.f, 0.f, -5.f), FVector(60.f, 50.f, 40.f), FRotator::ZeroRotator, FLinearColor(0.1f, 0.12f, 0.15f));
	Art->MakePart(this, Body, EZSShape::Cube, FVector(-90.f, 0.f, 10.f), FVector(110.f, 18.f, 14.f), FRotator::ZeroRotator, Accent);
	Art->MakePart(this, Body, EZSShape::Cylinder, FVector(60.f, 0.f, -45.f), FVector(12.f, 12.f, 60.f), FRotator(-90.f, 0.f, 0.f), FLinearColor(0.08f, 0.08f, 0.08f));
	// Four arms with rotors.
	for (int32 Index = 0; Index < 4; ++Index)
	{
		const float Yaw = 45.f + 90.f * Index;
		const FVector Dir = FRotator(0.f, Yaw, 0.f).Vector();
		Art->MakeLimb(this, Body, FVector(0.f, 0.f, 15.f), Dir * 120.f + FVector(0.f, 0.f, 25.f), 12.f, Hull);
		USceneComponent* Rotor = NewObject<USceneComponent>(this);
		Rotor->SetupAttachment(Body);
		Rotor->RegisterComponent();
		Rotor->SetRelativeLocation(Dir * 120.f + FVector(0.f, 0.f, 32.f));
		Art->MakePart(this, Rotor, EZSShape::Cube, FVector::ZeroVector, FVector(110.f, 10.f, 2.f), FRotator::ZeroRotator, FLinearColor(0.05f, 0.05f, 0.05f));
		Art->MakePart(this, Rotor, EZSShape::Cylinder, FVector::ZeroVector, FVector(14.f, 14.f, 8.f), FRotator::ZeroRotator, Accent);
		Rotors.Add(Rotor);
	}
}

void AZSAttackDrone::Init(AController* InOwner, int32 InTeam, const FVector& InCenter)
{
	OwnerController = InOwner;
	Team = InTeam;
	OrbitCenter = InCenter;
	OrbitAngle = FMath::FRandRange(0.f, 360.f);
}

void AZSAttackDrone::PickOrbitCenter()
{
	// Circle over the enemies: the average position of the ones still standing.
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	const APlayerState* OwnerPS = OwnerController.IsValid() ? OwnerController->PlayerState.Get() : nullptr;
	FVector Sum = FVector::ZeroVector;
	int32 Count = 0;
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		const AZSCharacter* Other = *It;
		if (Other->IsAlive() && GS && OwnerPS && GS->AreEnemies(OwnerPS, Other->GetPlayerState()))
		{
			Sum += Other->GetActorLocation();
			++Count;
		}
	}
	if (Count > 0)
	{
		const FVector Target = Sum / Count;
		OrbitCenter = FMath::Lerp(OrbitCenter, FVector(Target.X, Target.Y, 0.f), 0.5f);
	}
}

AZSCharacter* AZSAttackDrone::FindTarget() const
{
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	const APlayerState* OwnerPS = OwnerController.IsValid() ? OwnerController->PlayerState.Get() : nullptr;
	if (!GS || !OwnerPS)
	{
		return nullptr;
	}
	AZSCharacter* Best = nullptr;
	float BestDist = Range;
	const FVector From = GetActorLocation() - FVector(0.f, 0.f, 60.f);
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		AZSCharacter* Other = *It;
		if (!Other->IsAlive() || !GS->AreEnemies(OwnerPS, Other->GetPlayerState()))
		{
			continue;
		}
		const FVector To = Other->GetActorLocation() + FVector(0.f, 0.f, 40.f);
		const float Dist = FVector::Distance(From, To);
		if (Dist >= BestDist)
		{
			continue;
		}
		FHitResult Hit;
		FCollisionQueryParams Params(SCENE_QUERY_STAT(ZSDroneLOS), false, this);
		Params.AddIgnoredActor(Other);
		if (GetWorld()->LineTraceSingleByChannel(Hit, From, To, ECC_Visibility, Params))
		{
			continue; // hiding under a roof works
		}
		Best = Other;
		BestDist = Dist;
	}
	return Best;
}

void AZSAttackDrone::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Age += DeltaSeconds;
	for (USceneComponent* Rotor : Rotors)
	{
		if (Rotor)
		{
			Rotor->AddLocalRotation(FRotator(0.f, 1800.f * DeltaSeconds, 0.f));
		}
	}
	if (!HasAuthority())
	{
		return;
	}
	if (!OwnerController.IsValid())
	{
		Destroy();
		return;
	}
	if (Age >= NextRetarget)
	{
		NextRetarget = Age + 4.f;
		PickOrbitCenter();
	}

	// Fly the orbit, hugging the terrain height below.
	OrbitAngle += DeltaSeconds * 360.f / 16.f;
	const FVector2D Offset(FMath::Cos(FMath::DegreesToRadians(OrbitAngle)) * OrbitRadius, FMath::Sin(FMath::DegreesToRadians(OrbitAngle)) * OrbitRadius);
	const FVector2D XY(OrbitCenter.X + Offset.X, OrbitCenter.Y + Offset.Y);
	const AZSMapGenerator* Map = AZSMapGenerator::Find(this);
	const float Ground = Map ? Map->GetGroundHeight(XY.X, XY.Y) : 0.f;
	const FVector Goal(XY.X, XY.Y, Ground + Altitude);
	const FVector NewLocation = FMath::VInterpTo(GetActorLocation(), Goal, DeltaSeconds, 1.5f);
	const FVector Velocity = (NewLocation - GetActorLocation()) / FMath::Max(DeltaSeconds, 0.001f);
	FRotator Facing = Velocity.Size2D() > 10.f ? Velocity.Rotation() : GetActorRotation();
	Facing.Pitch = 0.f;
	Facing.Roll = -12.f;
	SetActorLocationAndRotation(NewLocation, Facing);

	if (Age < NextShot)
	{
		return;
	}
	NextShot = Age + ShotInterval;
	AZSCharacter* Target = FindTarget();
	if (!Target)
	{
		return;
	}
	const FVector From = GetActorLocation() - FVector(0.f, 0.f, 60.f);
	FVector To = Target->GetActorLocation() + FVector(0.f, 0.f, FMath::FRandRange(-40.f, 60.f));
	// Strafing fire: roughly half the rounds connect, more when the target stands still.
	const float HitChance = Target->GetVelocity().Size2D() < 100.f ? 0.65f : 0.4f;
	const bool bHit = FMath::FRand() < HitChance;
	if (bHit)
	{
		Target->ApplyDamageFrom(ShotDamage, OwnerController.Get(), this, false, From, TEXT("Attack Drone"));
	}
	else
	{
		To += FVector(FMath::FRandRange(-150.f, 150.f), FMath::FRandRange(-150.f, 150.f), -60.f);
	}
	MulticastShot(From, To, bHit);
}

void AZSAttackDrone::MulticastShot_Implementation(FVector_NetQuantize From, FVector_NetQuantize To, bool bHit)
{
	if (GetNetMode() == NM_DedicatedServer)
	{
		return;
	}
	ZSFX::Tracer(GetWorld(), From, To);
	ZSFX::Impact(GetWorld(), To, (FVector(From) - FVector(To)).GetSafeNormal(), bHit, false);
	ZSAudio::PlayShot(this, From, EZSWeaponClass::LMG, false, false);
}
