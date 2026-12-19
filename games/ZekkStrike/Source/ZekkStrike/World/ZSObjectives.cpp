#include "World/ZSObjectives.h"
#include "Player/ZSCharacter.h"
#include "Core/ZSArt.h"
#include "Core/ZSTypes.h"
#include "Game/ZSGameState.h"
#include "FX/ZSAudio.h"
#include "FX/ZSEffects.h"
#include "Components/TextRenderComponent.h"
#include "Components/PointLightComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"
#include "Camera/PlayerCameraManager.h"
#include "Net/UnrealNetwork.h"

// ====================================================================================
// Flag
// ====================================================================================

AZSFlag::AZSFlag()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	FlagRoot = CreateDefaultSubobject<USceneComponent>(TEXT("FlagRoot"));
	FlagRoot->SetupAttachment(RootComponent);
	StandRoot = CreateDefaultSubobject<USceneComponent>(TEXT("StandRoot"));
	StandRoot->SetupAttachment(RootComponent);
	StandRoot->SetUsingAbsoluteLocation(true);
	StandRoot->SetUsingAbsoluteRotation(true);
}

void AZSFlag::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSFlag, Team);
	DOREPLIFETIME(AZSFlag, State);
	DOREPLIFETIME(AZSFlag, Carrier);
	DOREPLIFETIME(AZSFlag, HomeLocation);
	DOREPLIFETIME(AZSFlag, DropLocation);
}

void AZSFlag::BeginPlay()
{
	Super::BeginPlay();
	OnRep_Visuals();
}

void AZSFlag::Init(int32 InTeam, const FVector& InHome)
{
	Team = InTeam;
	HomeLocation = InHome;
	ReturnHome();
	OnRep_Visuals();
}

void AZSFlag::BuildVisuals()
{
	if (GetNetMode() == NM_DedicatedServer || (bBuilt && BuiltTeam == Team))
	{
		return;
	}
	UZSArt* Art = UZSArt::Get(this);
	if (!Art)
	{
		return;
	}
	TArray<USceneComponent*> Old;
	FlagRoot->GetChildrenComponents(true, Old);
	StandRoot->GetChildrenComponents(true, Old);
	for (USceneComponent* Child : Old)
	{
		Child->DestroyComponent();
	}
	const FLinearColor Color = ZS::TeamColor(Team);
	const FLinearColor Dark = Color * 0.55f;
	// Pole and banner
	Art->MakePart(this, FlagRoot, EZSShape::Cylinder, FVector(0.f, 0.f, 120.f), FVector(8.f, 8.f, 240.f), FRotator::ZeroRotator, FLinearColor(0.85f, 0.85f, 0.9f));
	Art->MakePart(this, FlagRoot, EZSShape::Cube, FVector(48.f, 0.f, 200.f), FVector(90.f, 4.f, 60.f), FRotator::ZeroRotator, Color);
	Art->MakePart(this, FlagRoot, EZSShape::Cube, FVector(48.f, 0.f, 200.f), FVector(40.f, 5.f, 25.f), FRotator::ZeroRotator, FLinearColor::White);
	Art->MakePart(this, FlagRoot, EZSShape::Sphere, FVector(0.f, 0.f, 245.f), FVector(18.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.85f, 0.2f));
	// Base stand (stays at home)
	Art->MakePart(this, StandRoot, EZSShape::Cylinder, FVector(0.f, 0.f, 6.f), FVector(320.f, 320.f, 12.f), FRotator::ZeroRotator, Dark);
	Art->MakePart(this, StandRoot, EZSShape::Cylinder, FVector(0.f, 0.f, 10.f), FVector(240.f, 240.f, 14.f), FRotator::ZeroRotator, Color);
	Art->MakePart(this, StandRoot, EZSShape::Cylinder, FVector(0.f, 0.f, 14.f), FVector(110.f, 110.f, 14.f), FRotator::ZeroRotator, FLinearColor(0.95f, 0.95f, 0.95f));
	bBuilt = true;
	BuiltTeam = Team;
}

void AZSFlag::OnRep_Visuals()
{
	BuildVisuals();
	StandRoot->SetWorldLocation(HomeLocation);
	SetActorLocation(GetFlagLocation());
	FlagRoot->SetRelativeScale3D(State == EZSFlagState::Carried ? FVector(0.6f) : FVector(1.f));
}

void AZSFlag::PickUp(AZSCharacter* NewCarrier)
{
	Carrier = NewCarrier;
	State = EZSFlagState::Carried;
	OnRep_Visuals();
	ForceNetUpdate();
}

void AZSFlag::Drop(const FVector& Where)
{
	Carrier = nullptr;
	State = EZSFlagState::Dropped;
	DropLocation = Where;
	DroppedTime = GetWorld()->GetTimeSeconds();
	OnRep_Visuals();
	ForceNetUpdate();
}

void AZSFlag::ReturnHome()
{
	Carrier = nullptr;
	State = EZSFlagState::Home;
	OnRep_Visuals();
	ForceNetUpdate();
}

FVector AZSFlag::GetFlagLocation() const
{
	switch (State)
	{
	case EZSFlagState::Carried:
		if (Carrier && Carrier->GetFlagAnchor())
		{
			return Carrier->GetFlagAnchor()->GetComponentLocation();
		}
		return GetActorLocation();
	case EZSFlagState::Dropped:
		return DropLocation;
	default:
		return FVector(HomeLocation) + FVector(0.f, 0.f, 20.f);
	}
}

void AZSFlag::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	SetActorLocation(GetFlagLocation());
	// Gentle spin when idle, so it reads as a pickup.
	if (State != EZSFlagState::Carried)
	{
		FlagRoot->AddLocalRotation(FRotator(0.f, 50.f * DeltaSeconds, 0.f));
	}
	else if (Carrier)
	{
		FlagRoot->SetWorldRotation(FRotator(0.f, Carrier->GetActorRotation().Yaw + 180.f, 0.f));
	}
}

// ====================================================================================
// Bomb site
// ====================================================================================

AZSBombSite::AZSBombSite()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Letter = CreateDefaultSubobject<UTextRenderComponent>(TEXT("Letter"));
	Letter->SetupAttachment(RootComponent);
	Letter->SetRelativeLocation(FVector(0.f, 0.f, 520.f));
	Letter->SetHorizontalAlignment(EHTA_Center);
	Letter->SetVerticalAlignment(EVRTA_TextCenter);
	Letter->SetWorldSize(260.f);
	Letter->SetTextRenderColor(FColor(255, 214, 60));
}

void AZSBombSite::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSBombSite, SiteIndex);
}

void AZSBombSite::Init(int32 InIndex)
{
	SiteIndex = InIndex;
	OnRep_SiteIndex();
}

void AZSBombSite::OnRep_SiteIndex()
{
	Letter->SetText(FText::FromString(GetSiteName()));
	if (!bBuilt && GetNetMode() != NM_DedicatedServer)
	{
		if (UZSArt* Art = UZSArt::Get(this))
		{
			// A squat "bomb target" box in the middle of the pad.
			Art->MakePart(this, RootComponent, EZSShape::Cube, FVector(0.f, 0.f, 45.f), FVector(160.f, 110.f, 90.f), FRotator::ZeroRotator, FLinearColor(0.15f, 0.15f, 0.18f));
			Art->MakePart(this, RootComponent, EZSShape::Cube, FVector(0.f, 0.f, 92.f), FVector(150.f, 100.f, 6.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.75f, 0.05f));
			bBuilt = true;
		}
	}
}

void AZSBombSite::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	// Face the local camera so the letter is always readable.
	if (const UWorld* World = GetWorld())
	{
		if (APlayerController* PC = World->GetFirstPlayerController())
		{
			if (PC->PlayerCameraManager)
			{
				const FVector ToCam = PC->PlayerCameraManager->GetCameraLocation() - Letter->GetComponentLocation();
				Letter->SetWorldRotation(FRotator(0.f, ToCam.Rotation().Yaw, 0.f));
			}
		}
	}
}

// ====================================================================================
// Bomb
// ====================================================================================

AZSBomb::AZSBomb()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Visual = CreateDefaultSubobject<USceneComponent>(TEXT("Visual"));
	Visual->SetupAttachment(RootComponent);
	Light = CreateDefaultSubobject<UPointLightComponent>(TEXT("Light"));
	Light->SetupAttachment(Visual);
	Light->SetRelativeLocation(FVector(0.f, 0.f, 40.f));
	Light->SetIntensity(0.f);
	Light->SetAttenuationRadius(500.f);
	Light->SetLightColor(FLinearColor(1.f, 0.1f, 0.05f));
	Light->SetCastShadows(false);
}

void AZSBomb::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSBomb, State);
	DOREPLIFETIME(AZSBomb, Carrier);
	DOREPLIFETIME(AZSBomb, RestLocation);
	DOREPLIFETIME(AZSBomb, PlantedSite);
	DOREPLIFETIME(AZSBomb, ExplodeTime);
}

void AZSBomb::BeginPlay()
{
	Super::BeginPlay();
	if (GetNetMode() != NM_DedicatedServer)
	{
		if (UZSArt* Art = UZSArt::Get(this))
		{
			Art->MakePart(this, Visual, EZSShape::Cube, FVector(0.f, 0.f, 16.f), FVector(56.f, 36.f, 30.f), FRotator::ZeroRotator, FLinearColor(0.2f, 0.22f, 0.18f));
			Art->MakePart(this, Visual, EZSShape::Cube, FVector(0.f, 0.f, 33.f), FVector(30.f, 20.f, 4.f), FRotator::ZeroRotator, FLinearColor(0.1f, 0.6f, 0.2f));
			Art->MakePart(this, Visual, EZSShape::Cylinder, FVector(-18.f, 0.f, 16.f), FVector(10.f, 10.f, 34.f), FRotator(0.f, 0.f, 90.f), FLinearColor(0.85f, 0.2f, 0.1f));
			Beacon = Art->MakePart(this, Visual, EZSShape::Sphere, FVector(18.f, 0.f, 38.f), FVector(10.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.1f, 0.05f));
		}
	}
	OnRep_State();
}

void AZSBomb::OnRep_State()
{
	// Hidden while carried: the carrier's HUD shows a bomb icon instead.
	Visual->SetVisibility(State != EZSBombState::Carried && State != EZSBombState::Exploded, true);
	SetActorLocation(GetBombLocation());
	if (State == EZSBombState::Exploded && !bExplosionShown && GetNetMode() != NM_DedicatedServer)
	{
		bExplosionShown = true;
		ZSFX::Explosion(GetWorld(), GetBombLocation() + FVector(0.f, 0.f, 50.f), 1200.f);
	}
}

void AZSBomb::GiveTo(AZSCharacter* NewCarrier)
{
	Carrier = NewCarrier;
	State = EZSBombState::Carried;
	OnRep_State();
	ForceNetUpdate();
}

void AZSBomb::Drop(const FVector& Where)
{
	Carrier = nullptr;
	State = EZSBombState::Dropped;
	RestLocation = Where;
	OnRep_State();
	ForceNetUpdate();
}

void AZSBomb::Plant(const FVector& Where, int32 Site, float ExplodeAt)
{
	Carrier = nullptr;
	State = EZSBombState::Planted;
	RestLocation = Where;
	PlantedSite = Site;
	ExplodeTime = ExplodeAt;
	OnRep_State();
	ForceNetUpdate();
}

void AZSBomb::SetDefused()
{
	State = EZSBombState::Defused;
	OnRep_State();
	ForceNetUpdate();
}

void AZSBomb::SetExploded()
{
	State = EZSBombState::Exploded;
	OnRep_State();
	ForceNetUpdate();
}

FVector AZSBomb::GetBombLocation() const
{
	if (State == EZSBombState::Carried && Carrier)
	{
		return Carrier->GetActorLocation();
	}
	return RestLocation;
}

void AZSBomb::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	SetActorLocation(GetBombLocation());
	if (GetNetMode() == NM_DedicatedServer)
	{
		return;
	}
	if (State == EZSBombState::Planted)
	{
		const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
		const float Left = GS ? ExplodeTime - GS->GetServerWorldTimeSeconds() : 10.f;
		const float Interval = FMath::Clamp(Left / 45.f, 0.08f, 1.f);
		const float Now = GetWorld()->GetTimeSeconds();
		if (Now >= NextBeep)
		{
			NextBeep = Now + Interval;
			ZSAudio::PlayDryFire(this);
			Light->SetIntensity(6000.f);
		}
		Light->SetIntensity(FMath::FInterpTo(Light->Intensity, 0.f, DeltaSeconds, 10.f));
	}
	else if (State == EZSBombState::Dropped)
	{
		Visual->AddLocalRotation(FRotator(0.f, 60.f * DeltaSeconds, 0.f));
		Light->SetIntensity(0.f);
	}
	else
	{
		Light->SetIntensity(0.f);
	}
}

// ============================================================================ dog tag

AZSDogTag::AZSDogTag()
{
	PrimaryActorTick.bCanEverTick = true;
	bReplicates = true;
	bAlwaysRelevant = true;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Spinner = CreateDefaultSubobject<USceneComponent>(TEXT("Spinner"));
	Spinner->SetupAttachment(RootComponent);
	Spinner->SetRelativeLocation(FVector(0.f, 0.f, 55.f));
}

void AZSDogTag::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSDogTag, VictimTeam);
	DOREPLIFETIME(AZSDogTag, KillerTeam);
	DOREPLIFETIME(AZSDogTag, bCollected);
}

void AZSDogTag::Init(int32 InVictimTeam, int32 InKillerTeam, AController* InKiller)
{
	VictimTeam = InVictimTeam;
	KillerTeam = InKillerTeam;
	Killer = InKiller;
}

void AZSDogTag::BeginPlay()
{
	Super::BeginPlay();
	SpawnTime = GetWorld()->GetTimeSeconds();
	SetLifeSpan(Lifetime);
	if (UZSArt* Art = UZSArt::Get(this))
	{
		const FLinearColor Color = ZS::TeamColor(VictimTeam);
		// Two chunky tags on a ball chain, plus a soft ring on the ground.
		Art->MakePart(this, Spinner, EZSShape::Cube, FVector(0.f, -6.f, 0.f), FVector(3.f, 22.f, 32.f), FRotator(0.f, 0.f, 8.f), Color);
		Art->MakePart(this, Spinner, EZSShape::Cube, FVector(2.f, 6.f, -3.f), FVector(3.f, 22.f, 32.f), FRotator(0.f, 0.f, -8.f), FLinearColor(0.85f, 0.85f, 0.9f));
		Art->MakePart(this, Spinner, EZSShape::Cylinder, FVector(0.f, 0.f, 20.f), FVector(16.f, 16.f, 2.f), FRotator(90.f, 0.f, 0.f), FLinearColor(0.6f, 0.6f, 0.65f));
		Art->MakePart(this, RootComponent, EZSShape::Cylinder, FVector(0.f, 0.f, 2.f), FVector(110.f, 110.f, 2.f), FRotator::ZeroRotator, Color * 0.6f);
	}
}

void AZSDogTag::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	const float T = GetWorld()->GetTimeSeconds() - SpawnTime;
	Spinner->SetRelativeLocation(FVector(0.f, 0.f, 55.f + FMath::Sin(T * 3.f) * 8.f));
	Spinner->AddLocalRotation(FRotator(0.f, 150.f * DeltaSeconds, 0.f));
}

void AZSDogTag::Collect()
{
	if (bCollected)
	{
		return;
	}
	bCollected = true;
	OnRep_Collected();
	SetLifeSpan(0.5f);
}

void AZSDogTag::OnRep_Collected()
{
	if (!bCollected)
	{
		return;
	}
	SetActorHiddenInGame(true);
	ZSFX::Eliminated(GetWorld(), GetActorLocation() + FVector(0.f, 0.f, 55.f), ZS::TeamColor(VictimTeam));
}
