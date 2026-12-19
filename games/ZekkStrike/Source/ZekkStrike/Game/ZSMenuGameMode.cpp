#include "Game/ZSMenuGameMode.h"
#include "Player/ZSMenuPlayerController.h"
#include "UI/ZSMenuHUD.h"
#include "Core/ZSArt.h"
#include "Weapons/ZSWeapon.h"
#include "World/ZSMeshBuilder.h"
#include "Camera/CameraComponent.h"
#include "ProceduralMeshComponent.h"
#include "Components/DirectionalLightComponent.h"
#include "Components/SkyLightComponent.h"
#include "Components/SkyAtmosphereComponent.h"
#include "Components/ExponentialHeightFogComponent.h"
#include "Components/PostProcessComponent.h"
#include "Engine/World.h"

AZSMenuGameMode::AZSMenuGameMode()
{
	DefaultPawnClass = nullptr;
	PlayerControllerClass = AZSMenuPlayerController::StaticClass();
	HUDClass = AZSMenuHUD::StaticClass();
	bStartPlayersAsSpectators = false;
}

// ----------------------------------------------------------------------------- stage

namespace
{
	const FVector WeaponSpot(0.f, 0.f, 160.f);
}

AZSMenuStage::AZSMenuStage()
{
	PrimaryActorTick.bCanEverTick = true;
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	Camera = CreateDefaultSubobject<UCameraComponent>(TEXT("Camera"));
	Camera->SetupAttachment(RootComponent);
	Camera->SetFieldOfView(50.f);
	// Off to the side so the gun sits right of the menu panel.
	Camera->SetRelativeLocation(WeaponSpot + FVector(-150.f, -45.f, 12.f));
	Camera->SetRelativeRotation(FRotator(-4.f, 2.f, 0.f));

	UDirectionalLightComponent* Sun = CreateDefaultSubobject<UDirectionalLightComponent>(TEXT("Sun"));
	Sun->SetupAttachment(RootComponent);
	Sun->SetMobility(EComponentMobility::Movable);
	Sun->SetRelativeRotation(FRotator(-35.f, 140.f, 0.f));
	Sun->SetIntensity(8.f);
	Sun->SetAtmosphereSunLight(true);

	USkyAtmosphereComponent* Atmosphere = CreateDefaultSubobject<USkyAtmosphereComponent>(TEXT("Atmosphere"));
	Atmosphere->SetupAttachment(RootComponent);

	USkyLightComponent* SkyLight = CreateDefaultSubobject<USkyLightComponent>(TEXT("SkyLight"));
	SkyLight->SetupAttachment(RootComponent);
	SkyLight->SetMobility(EComponentMobility::Movable);
	SkyLight->bRealTimeCapture = true;
	SkyLight->SourceType = SLS_CapturedScene;
	SkyLight->SetIntensity(1.3f);

	UExponentialHeightFogComponent* Fog = CreateDefaultSubobject<UExponentialHeightFogComponent>(TEXT("Fog"));
	Fog->SetupAttachment(RootComponent);
	Fog->SetFogDensity(0.01f);

	UPostProcessComponent* Post = CreateDefaultSubobject<UPostProcessComponent>(TEXT("Post"));
	Post->SetupAttachment(RootComponent);
	Post->bUnbound = true;
	Post->Settings.bOverride_ColorSaturation = true;
	Post->Settings.ColorSaturation = FVector4(1.2f, 1.2f, 1.2f, 1.f);
	Post->Settings.bOverride_DepthOfFieldFocalDistance = true;
	Post->Settings.DepthOfFieldFocalDistance = 150.f;
	Post->Settings.bOverride_DepthOfFieldFstop = true;
	Post->Settings.DepthOfFieldFstop = 2.f;

	Scenery = CreateDefaultSubobject<UProceduralMeshComponent>(TEXT("Scenery"));
	Scenery->SetupAttachment(RootComponent);
	Scenery->SetCollisionEnabled(ECollisionEnabled::NoCollision);
}

void AZSMenuStage::BeginPlay()
{
	Super::BeginPlay();
	BuildScenery();
}

void AZSMenuStage::BuildScenery()
{
	FZSMeshBuilder B;
	FRandomStream Rng(FDateTime::Now().GetDayOfYear());
	// Grassy island with a dirt rim
	B.AddPrism(FVector(0.f, 0.f, -400.f), 2600.f, 400.f, 14, FColor(98, 186, 72), 2500.f);
	B.AddCone(FVector(0.f, 0.f, -400.f), 2600.f, -1400.f, 14, FColor(150, 110, 70));
	// Display plinth
	B.AddPrism(FVector(0.f, 0.f, 0.f), 90.f, 100.f, 8, FColor(240, 240, 245), 80.f);
	B.AddPrism(FVector(0.f, 0.f, 100.f), 82.f, 8.f, 8, FColor(250, 196, 50), 82.f);
	// Trees and rocks around the edge
	for (int32 Index = 0; Index < 26; ++Index)
	{
		const float Angle = Rng.FRandRange(0.f, 2.f * PI);
		const float Dist = Rng.FRandRange(700.f, 2300.f);
		const FVector Base(FMath::Cos(Angle) * Dist, FMath::Sin(Angle) * Dist, 0.f);
		if (Base.X < 0.f && FMath::Abs(Base.Y) < 600.f)
		{
			continue; // keep the camera's view clear
		}
		if (Rng.FRand() < 0.7f)
		{
			const float H = Rng.FRandRange(300.f, 500.f);
			B.AddPrism(Base, 35.f, H, 6, FColor(112, 76, 46), 26.f);
			const FColor Leaf = Rng.FRand() < 0.5f ? FColor(62, 156, 52) : FColor(236, 124, 40);
			B.AddBlob(Base + FVector(0.f, 0.f, H + 120.f), FVector(240.f, 240.f, 200.f), Index * 31, 0.2f, Leaf);
			B.AddBlob(Base + FVector(90.f, 40.f, H + 260.f), FVector(160.f, 160.f, 140.f), Index * 47, 0.2f, Leaf);
		}
		else
		{
			B.AddBlob(Base + FVector(0.f, 0.f, 40.f), FVector(Rng.FRandRange(80.f, 180.f)), Index * 13, 0.3f, FColor(138, 136, 142));
		}
	}
	// Clouds
	for (int32 Index = 0; Index < 10; ++Index)
	{
		const FVector C(Rng.FRandRange(1500.f, 9000.f), Rng.FRandRange(-6000.f, 6000.f), Rng.FRandRange(1500.f, 3500.f));
		B.AddBlob(C, FVector(900.f, 600.f, 300.f), Index * 7, 0.15f, FColor(250, 251, 255));
	}
	B.Build(Scenery, UZSArt::Get(this), false);
}

void AZSMenuStage::ShowWeapon(const FZSWeaponBuild& Build)
{
	if (!PreviewWeapon)
	{
		FActorSpawnParameters Params;
		Params.Owner = this;
		PreviewWeapon = GetWorld()->SpawnActor<AZSWeapon>(AZSWeapon::StaticClass(), FTransform(GetActorLocation() + WeaponSpot), Params);
		if (!PreviewWeapon)
		{
			return;
		}
		PreviewWeapon->SetReplicates(false);
		PreviewWeapon->SetPreviewMode();
	}
	PreviewWeapon->SetActorHiddenInGame(false);
	if (PreviewWeapon->GetBuild() != Build)
	{
		PreviewWeapon->SetBuild(Build);
	}
}

void AZSMenuStage::HideWeapon()
{
	if (PreviewWeapon)
	{
		PreviewWeapon->SetActorHiddenInGame(true);
	}
}

void AZSMenuStage::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	Time += DeltaSeconds;
	// Slow camera drift for a living background.
	Camera->SetRelativeLocation(WeaponSpot + FVector(-150.f, -45.f + FMath::Sin(Time * 0.25f) * 6.f, 12.f + FMath::Sin(Time * 0.4f) * 3.f));
}
