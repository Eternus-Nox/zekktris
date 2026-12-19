#include "Player/ZSCharacter.h"
#include "Player/ZSMovementComponent.h"
#include "Player/ZSPlayerController.h"
#include "Player/ZSPlayerState.h"
#include "Weapons/ZSWeapon.h"
#include "Weapons/ZSGrenade.h"
#include "Weapons/ZSExplosives.h"
#include "Game/ZSGameMode.h"
#include "Game/ZSGameState.h"
#include "Core/ZSArt.h"
#include "Core/ZSInput.h"
#include "FX/ZSEffects.h"
#include "FX/ZSAudio.h"
#include "Camera/CameraComponent.h"
#include "Components/CapsuleComponent.h"
#include "Components/SphereComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Components/SkeletalMeshComponent.h"
#include "EnhancedInputComponent.h"
#include "Net/UnrealNetwork.h"
#include "Engine/World.h"

namespace
{
	constexpr float SlideDuration = 0.85f;
	constexpr float SlideStartSpeed = 1150.f;
	constexpr float StandEye = 165.f;
	constexpr float CrouchEye = 102.f;

	void SetupHitbox(UPrimitiveComponent* Box)
	{
		Box->SetCollisionProfileName(TEXT("NoCollision"));
		Box->SetCollisionEnabled(ECollisionEnabled::QueryOnly);
		Box->SetCollisionObjectType(ECC_Pawn);
		Box->SetCollisionResponseToAllChannels(ECR_Ignore);
		Box->SetCollisionResponseToChannel(ZS_TRACE_WEAPON, ECR_Block);
		Box->SetGenerateOverlapEvents(false);
		Box->SetCanEverAffectNavigation(false);
		Box->SetHiddenInGame(true);
	}
}

AZSCharacter::AZSCharacter(const FObjectInitializer& ObjectInitializer)
	: Super(ObjectInitializer.SetDefaultSubobjectClass<UZSMovementComponent>(ACharacter::CharacterMovementComponentName))
{
	PrimaryActorTick.bCanEverTick = true;
	bUseControllerRotationYaw = true;
	bUseControllerRotationPitch = false;
	bUseControllerRotationRoll = false;
	AutoPossessAI = EAutoPossessAI::Disabled;

	GetCapsuleComponent()->InitCapsuleSize(34.f, 92.f);
	GetCapsuleComponent()->SetCollisionResponseToChannel(ZS_TRACE_WEAPON, ECR_Ignore);
	BaseEyeHeight = StandEye - 92.f;
	CrouchedEyeHeight = CrouchEye - 58.f;

	// The default skeletal mesh is unused: bodies are built from primitives.
	GetMesh()->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	GetMesh()->SetComponentTickEnabled(false);
	GetMesh()->SetHiddenInGame(true);

	FirstPersonCamera = CreateDefaultSubobject<UCameraComponent>(TEXT("FirstPersonCamera"));
	FirstPersonCamera->SetupAttachment(GetCapsuleComponent());
	FirstPersonCamera->SetRelativeLocation(FVector(0.f, 0.f, BaseEyeHeight));
	FirstPersonCamera->bUsePawnControlRotation = true;
	FirstPersonCamera->SetFieldOfView(95.f);

	ViewmodelAnchor = CreateDefaultSubobject<USceneComponent>(TEXT("ViewmodelAnchor"));
	ViewmodelAnchor->SetupAttachment(FirstPersonCamera);

	BodyRoot = CreateDefaultSubobject<USceneComponent>(TEXT("BodyRoot"));
	BodyRoot->SetupAttachment(GetCapsuleComponent());
	BodyRoot->SetRelativeLocation(FVector(0.f, 0.f, -92.f));

	UpperBody = CreateDefaultSubobject<USceneComponent>(TEXT("UpperBody"));
	UpperBody->SetupAttachment(BodyRoot);

	AimPivot = CreateDefaultSubobject<USceneComponent>(TEXT("AimPivot"));
	AimPivot->SetupAttachment(UpperBody);
	AimPivot->SetRelativeLocation(FVector(0.f, 0.f, 142.f));

	ThirdPersonWeaponAnchor = CreateDefaultSubobject<USceneComponent>(TEXT("ThirdPersonWeaponAnchor"));
	ThirdPersonWeaponAnchor->SetupAttachment(AimPivot);
	ThirdPersonWeaponAnchor->SetRelativeLocation(ZSBody::TPAnchorOffset);

	LegPivotL = CreateDefaultSubobject<USceneComponent>(TEXT("LegPivotL"));
	LegPivotL->SetupAttachment(BodyRoot);
	LegPivotL->SetRelativeLocation(FVector(0.f, -11.f, 88.f));

	LegPivotR = CreateDefaultSubobject<USceneComponent>(TEXT("LegPivotR"));
	LegPivotR->SetupAttachment(BodyRoot);
	LegPivotR->SetRelativeLocation(FVector(0.f, 11.f, 88.f));

	FlagAnchor = CreateDefaultSubobject<USceneComponent>(TEXT("FlagAnchor"));
	FlagAnchor->SetupAttachment(UpperBody);
	FlagAnchor->SetRelativeLocation(FVector(-32.f, 0.f, 128.f));

	HeadHitbox = CreateDefaultSubobject<USphereComponent>(TEXT("HeadHitbox"));
	HeadHitbox->SetupAttachment(UpperBody);
	HeadHitbox->InitSphereRadius(21.f);
	HeadHitbox->SetRelativeLocation(FVector(2.f, 0.f, 173.f));
	SetupHitbox(HeadHitbox);

	BodyHitbox = CreateDefaultSubobject<UCapsuleComponent>(TEXT("BodyHitbox"));
	BodyHitbox->SetupAttachment(UpperBody);
	BodyHitbox->InitCapsuleSize(25.f, 52.f);
	BodyHitbox->SetRelativeLocation(FVector(0.f, 0.f, 110.f));
	SetupHitbox(BodyHitbox);

	LegHitbox = CreateDefaultSubobject<UCapsuleComponent>(TEXT("LegHitbox"));
	LegHitbox->SetupAttachment(BodyRoot);
	LegHitbox->InitCapsuleSize(21.f, 44.f);
	LegHitbox->SetRelativeLocation(FVector(0.f, 0.f, 46.f));
	SetupHitbox(LegHitbox);
}

void AZSCharacter::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSCharacter, Weapons);
	DOREPLIFETIME_CONDITION(AZSCharacter, CurrentWeaponIndex, COND_SkipOwner);
	DOREPLIFETIME(AZSCharacter, Health);
	DOREPLIFETIME(AZSCharacter, bIsDead);
	DOREPLIFETIME_CONDITION(AZSCharacter, bIsSprinting, COND_SkipOwner);
	DOREPLIFETIME_CONDITION(AZSCharacter, bIsAiming, COND_SkipOwner);
	DOREPLIFETIME_CONDITION(AZSCharacter, bReloading, COND_SkipOwner);
	DOREPLIFETIME_CONDITION(AZSCharacter, Grenades, COND_OwnerOnly);
	DOREPLIFETIME(AZSCharacter, InteractProgress);
	DOREPLIFETIME(AZSCharacter, InteractType);
	DOREPLIFETIME(AZSCharacter, LastLoudShotTime);
	DOREPLIFETIME(AZSCharacter, SpottedUntil);
}

void AZSCharacter::BeginPlay()
{
	Super::BeginPlay();
	SpawnTime = GetWorld()->GetTimeSeconds();
	Health = MaxHealth;
	EyeHeight = StandEye;
	if (GetNetMode() != NM_DedicatedServer)
	{
		RefreshAppearance();
	}
}

void AZSCharacter::PossessedBy(AController* NewController)
{
	Super::PossessedBy(NewController);
	AppearanceTeam = -100; // force a refresh with the new player state
}

void AZSCharacter::OnRep_PlayerState()
{
	Super::OnRep_PlayerState();
	AppearanceTeam = -100;
}

void AZSCharacter::Destroyed()
{
	if (HasAuthority())
	{
		for (AZSWeapon* Weapon : Weapons)
		{
			if (Weapon)
			{
				Weapon->Destroy();
			}
		}
	}
	Super::Destroyed();
}

FVector AZSCharacter::GetPawnViewLocation() const
{
	return FirstPersonCamera ? FirstPersonCamera->GetComponentLocation() : Super::GetPawnViewLocation();
}

bool AZSCharacter::CanJumpInternal_Implementation() const
{
	// Jumping out of a crouch or slide stands you up (handled by the movement component).
	return JumpIsAllowedInternal();
}

// ============================================================================ queries

int32 AZSCharacter::GetTeam() const
{
	const AZSPlayerState* PS = GetPlayerState<AZSPlayerState>();
	return PS ? PS->Team : ZS_NO_TEAM;
}

AZSPlayerState* AZSCharacter::GetZSPlayerState() const
{
	return GetPlayerState<AZSPlayerState>();
}

AZSPlayerController* AZSCharacter::GetZSController() const
{
	return Cast<AZSPlayerController>(Controller);
}

AZSWeapon* AZSCharacter::GetWeapon(int32 Index) const
{
	return Weapons.IsValidIndex(Index) ? Weapons[Index].Get() : nullptr;
}

AZSWeapon* AZSCharacter::GetCurrentWeapon() const
{
	return GetWeapon(CurrentWeaponIndex);
}

bool AZSCharacter::IsSliding() const
{
	return GetWorld() && GetWorld()->GetTimeSeconds() < SlideEndTime;
}

float AZSCharacter::GetSlideSpeed() const
{
	const float Left = FMath::Clamp((SlideEndTime - GetWorld()->GetTimeSeconds()) / SlideDuration, 0.f, 1.f);
	return FMath::Lerp(GetCharacterMovement()->MaxWalkSpeedCrouched, SlideStartSpeed, Left);
}

float AZSCharacter::GetReloadProgress() const
{
	if (!bReloading || ReloadDuration <= 0.f)
	{
		return 0.f;
	}
	return FMath::Clamp(1.f - (ReloadEndTime - GetWorld()->GetTimeSeconds()) / ReloadDuration, 0.f, 1.f);
}

float AZSCharacter::GetSpreadDegrees() const
{
	const AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return 0.f;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const float Ads = ZS::Smooth(AdsAlpha);
	const float Hip = S.HipSpread * (HasPerk(EZSPerk::SteadyAim) ? 0.7f : 1.f);
	const float Base = FMath::Lerp(Hip, S.AdsSpread, Ads);
	const float MoveFactor = FMath::Clamp(GetVelocity().Size2D() / 470.f, 0.f, 1.f);
	const float Move = MoveFactor * S.MoveSpread * (1.f - Ads * 0.85f);
	const float Air = GetCharacterMovement()->IsFalling() ? 3.f * (1.f - Ads * 0.6f) : 0.f;
	const float Crouch = bIsCrouched ? 0.8f : 1.f;
	return (Base + Move + Air + Bloom * (1.f - Ads * 0.75f)) * Crouch;
}

bool AZSCharacter::IsScoped() const
{
	const AZSWeapon* Weapon = GetCurrentWeapon();
	return Weapon && Weapon->GetStats().bScope && AdsAlpha > 0.92f;
}

bool AZSCharacter::IsMovementLocked() const
{
	if (bIsDead || InteractProgress > 0.f)
	{
		return true;
	}
	const AZSGameState* GS = GetWorld() ? GetWorld()->GetGameState<AZSGameState>() : nullptr;
	return GS && GS->IsGameplayFrozen();
}

float AZSCharacter::GetWeaponMoveMultiplier() const
{
	const AZSWeapon* Weapon = GetCurrentWeapon();
	const float Perk = HasPerk(EZSPerk::Lightweight) ? 1.07f : 1.f;
	return (Weapon ? Weapon->GetStats().MoveSpeed : 1.f) * Perk;
}

bool AZSCharacter::HasPerk(EZSPerk Perk) const
{
	const AZSPlayerState* PS = GetZSPlayerState();
	return PS && PS->HasPerk(Perk);
}

bool AZSCharacter::IsHeadHitbox(const UPrimitiveComponent* Component) const
{
	return Component && Component == HeadHitbox;
}

bool AZSCharacter::CanUseInput() const
{
	const AZSPlayerController* PC = GetZSController();
	return PC && !PC->IsMenuOpen() && IsAlive();
}

// ============================================================================ input

void AZSCharacter::SetupPlayerInputComponent(UInputComponent* PlayerInputComponent)
{
	Super::SetupPlayerInputComponent(PlayerInputComponent);
	UEnhancedInputComponent* Input = Cast<UEnhancedInputComponent>(PlayerInputComponent);
	AZSPlayerController* PC = GetZSController();
	UZSInputSet* Set = PC ? PC->GetInputSet() : nullptr;
	if (!Input || !Set)
	{
		return;
	}
	Input->BindAction(Set->Move, ETriggerEvent::Triggered, this, &AZSCharacter::OnMove);
	Input->BindAction(Set->Move, ETriggerEvent::Completed, this, &AZSCharacter::OnMove);
	Input->BindAction(Set->LookMouse, ETriggerEvent::Triggered, this, &AZSCharacter::OnLookMouse);
	Input->BindAction(Set->LookStick, ETriggerEvent::Triggered, this, &AZSCharacter::OnLookStick);
	Input->BindAction(Set->Fire, ETriggerEvent::Started, this, &AZSCharacter::OnFirePressed);
	Input->BindAction(Set->Fire, ETriggerEvent::Completed, this, &AZSCharacter::OnFireReleased);
	Input->BindAction(Set->Aim, ETriggerEvent::Started, this, &AZSCharacter::OnAimPressed);
	Input->BindAction(Set->Aim, ETriggerEvent::Completed, this, &AZSCharacter::OnAimReleased);
	Input->BindAction(Set->Jump, ETriggerEvent::Started, this, &AZSCharacter::OnJumpPressed);
	Input->BindAction(Set->Crouch, ETriggerEvent::Started, this, &AZSCharacter::OnCrouchPressed);
	Input->BindAction(Set->Sprint, ETriggerEvent::Started, this, &AZSCharacter::OnSprintPressed);
	Input->BindAction(Set->Reload, ETriggerEvent::Started, this, &AZSCharacter::OnReloadPressed);
	Input->BindAction(Set->SwitchWeapon, ETriggerEvent::Started, this, &AZSCharacter::OnSwitchPressed);
	Input->BindAction(Set->Weapon1, ETriggerEvent::Started, this, &AZSCharacter::OnWeapon1Pressed);
	Input->BindAction(Set->Weapon2, ETriggerEvent::Started, this, &AZSCharacter::OnWeapon2Pressed);
	Input->BindAction(Set->Melee, ETriggerEvent::Started, this, &AZSCharacter::OnMeleePressed);
	Input->BindAction(Set->Grenade, ETriggerEvent::Started, this, &AZSCharacter::OnGrenadePressed);
	Input->BindAction(Set->Killstreak, ETriggerEvent::Started, this, &AZSCharacter::OnKillstreakPressed);
	Input->BindAction(Set->Interact, ETriggerEvent::Started, this, &AZSCharacter::OnInteractPressed);
	Input->BindAction(Set->Interact, ETriggerEvent::Completed, this, &AZSCharacter::OnInteractReleased);
}

void AZSCharacter::OnMove(const FInputActionValue& Value)
{
	MoveInput = CanUseInput() ? Value.Get<FVector2D>() : FVector2D::ZeroVector;
	if (MoveInput.IsNearlyZero())
	{
		return;
	}
	const FRotator Yaw(0.f, GetControlRotation().Yaw, 0.f);
	AddMovementInput(FRotationMatrix(Yaw).GetUnitAxis(EAxis::X), MoveInput.Y);
	AddMovementInput(FRotationMatrix(Yaw).GetUnitAxis(EAxis::Y), MoveInput.X);
}

void AZSCharacter::OnLookMouse(const FInputActionValue& Value)
{
	if (!CanUseInput())
	{
		return;
	}
	const FZSUserSettings& Settings = GetZSController()->GetUserSettings();
	const FVector2D Delta = Value.Get<FVector2D>();
	const AZSWeapon* Weapon = GetCurrentWeapon();
	const float Zoom = Weapon ? Weapon->GetStats().Zoom : 1.f;
	// Scale aim sensitivity with the zoom so tracking feels the same through any optic.
	const float AdsScale = FMath::Lerp(1.f, Settings.AdsSensitivity / FMath::Max(Zoom, 1.f), ZS::Smooth(AdsAlpha));
	const float Scale = 2.5f * Settings.MouseSensitivity * AdsScale;
	const float Invert = Settings.bInvertY ? -1.f : 1.f;
	AddLook(Delta.X * Scale, Delta.Y * Scale * Invert);
	Sway.Yaw = FMath::Clamp(Sway.Yaw - Delta.X * Scale * 0.4f, -5.f, 5.f);
	Sway.Pitch = FMath::Clamp(Sway.Pitch - Delta.Y * Scale * 0.4f * Invert, -4.f, 4.f);
}

void AZSCharacter::OnLookStick(const FInputActionValue& Value)
{
	if (!CanUseInput())
	{
		return;
	}
	const FZSUserSettings& Settings = GetZSController()->GetUserSettings();
	FVector2D Stick = Value.Get<FVector2D>();
	auto Curve = [](float V) { return FMath::Sign(V) * FMath::Pow(FMath::Abs(V), 1.7f); };
	Stick = FVector2D(Curve(Stick.X), Curve(Stick.Y));
	const AZSWeapon* Weapon = GetCurrentWeapon();
	const float Zoom = Weapon ? Weapon->GetStats().Zoom : 1.f;
	const float AdsScale = FMath::Lerp(1.f, Settings.AdsSensitivity / FMath::Max(Zoom, 1.f), ZS::Smooth(AdsAlpha));
	const float Rate = 230.f * Settings.StickSensitivity * AdsScale * GetWorld()->GetDeltaSeconds();
	const float Invert = Settings.bInvertY ? -1.f : 1.f;
	AddLook(Stick.X * Rate, Stick.Y * Rate * 0.75f * Invert);
	Sway.Yaw = FMath::Clamp(Sway.Yaw - Stick.X * Rate * 0.4f, -5.f, 5.f);
}

void AZSCharacter::AddLook(float YawDegrees, float PitchDegrees)
{
	if (!Controller)
	{
		return;
	}
	FRotator Rotation = Controller->GetControlRotation();
	Rotation.Yaw = FRotator::NormalizeAxis(Rotation.Yaw + YawDegrees);
	Rotation.Pitch = FMath::Clamp(FRotator::NormalizeAxis(Rotation.Pitch) + PitchDegrees, -88.f, 88.f);
	Rotation.Roll = 0.f;
	Controller->SetControlRotation(Rotation);
}

// ============================================================================ actions

void AZSCharacter::SetTriggerHeld(bool bHeld)
{
	bTriggerHeld = bHeld;
	if (bHeld)
	{
		RecoverRemaining = 0.f;
		if (bIsSprinting)
		{
			RequestSprint(false);
		}
	}
}

void AZSCharacter::SetAimHeld(bool bHeld)
{
	bAimHeld = bHeld;
	if (bHeld && bIsSprinting)
	{
		RequestSprint(false);
	}
	if (bIsAiming != bHeld)
	{
		bIsAiming = bHeld;
		if (!HasAuthority())
		{
			ServerSetAim(bHeld);
		}
	}
}

void AZSCharacter::ServerSetAim_Implementation(bool bOn)
{
	bIsAiming = bOn;
}

void AZSCharacter::RequestSprint(bool bOn)
{
	if (bIsDead)
	{
		return;
	}
	const float Now = GetWorld()->GetTimeSeconds();
	if (bOn)
	{
		if (IsSliding())
		{
			return;
		}
		if (bIsCrouched)
		{
			UnCrouch();
		}
		if (bAimHeld)
		{
			SetAimHeld(false);
		}
	}
	if (bIsSprinting == bOn)
	{
		return;
	}
	bIsSprinting = bOn;
	if (!bOn)
	{
		SprintEndTime = Now;
	}
	if (!HasAuthority())
	{
		ServerSetSprint(bOn);
	}
}

void AZSCharacter::ServerSetSprint_Implementation(bool bOn)
{
	bIsSprinting = bOn;
	if (!bOn)
	{
		SprintEndTime = GetWorld()->GetTimeSeconds();
	}
}

void AZSCharacter::RequestCrouch()
{
	if (bIsDead || IsSliding())
	{
		return;
	}
	if (bIsSprinting && GetCharacterMovement()->IsMovingOnGround() && GetVelocity().Size2D() > 450.f)
	{
		StartSlide();
		if (!HasAuthority())
		{
			ServerSlide();
		}
		return;
	}
	if (bIsCrouched)
	{
		UnCrouch();
	}
	else
	{
		Crouch();
	}
}

void AZSCharacter::ServerSlide_Implementation()
{
	if (!IsSliding() && GetCharacterMovement()->IsMovingOnGround())
	{
		StartSlide();
	}
}

void AZSCharacter::StartSlide()
{
	UCharacterMovementComponent* Move = GetCharacterMovement();
	bIsSprinting = false;
	SprintEndTime = GetWorld()->GetTimeSeconds();
	Crouch();
	SlideEndTime = GetWorld()->GetTimeSeconds() + SlideDuration;
	Move->GroundFriction = 0.6f;
	Move->BrakingDecelerationWalking = 350.f;
	FVector Direction = GetVelocity().GetSafeNormal2D();
	if (Direction.IsNearlyZero())
	{
		Direction = GetActorForwardVector();
	}
	Move->Velocity = Direction * SlideStartSpeed + FVector(0.f, 0.f, Move->Velocity.Z);
}

void AZSCharacter::EndSlide()
{
	SlideEndTime = -10.f;
	UCharacterMovementComponent* Move = GetCharacterMovement();
	Move->GroundFriction = 9.f;
	Move->BrakingDecelerationWalking = 2400.f;
}

void AZSCharacter::RequestJump()
{
	if (bIsDead)
	{
		return;
	}
	if (IsSliding())
	{
		EndSlide();
	}
	if (bIsCrouched)
	{
		UnCrouch();
	}
	Jump();
}

void AZSCharacter::RequestReload()
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (bIsDead || bReloading || !Weapon || !Weapon->CanReload())
	{
		return;
	}
	BeginReload();
	if (IsPlayerControlled())
	{
		ZSAudio::PlayReload(this, GetActorLocation(), true);
	}
	if (!HasAuthority())
	{
		ServerReload();
	}
}

void AZSCharacter::BeginReload()
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return;
	}
	bReloading = true;
	BurstShotsLeft = 0;
	ReloadDuration = Weapon->GetStats().ReloadTime * (HasPerk(EZSPerk::Quickhands) ? 0.75f : 1.f);
	ReloadEndTime = GetWorld()->GetTimeSeconds() + ReloadDuration;
}

void AZSCharacter::ServerReload_Implementation()
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!bReloading && Weapon && Weapon->CanReload())
	{
		BeginReload();
		// Allow for latency so the server finishes no later than the client.
		ReloadEndTime -= 0.15f;
	}
}

void AZSCharacter::ClientSyncAmmo_Implementation(int32 WeaponIndex, int32 InMag, int32 Reserve)
{
	if (AZSWeapon* Weapon = GetWeapon(WeaponIndex))
	{
		Weapon->AmmoInMag = InMag;
		Weapon->AmmoReserve = Reserve;
	}
}

void AZSCharacter::RequestSwitchWeapon(int32 Index)
{
	if (bIsDead || Weapons.Num() < 2)
	{
		return;
	}
	if (Index < 0)
	{
		Index = 1 - CurrentWeaponIndex;
	}
	if (Index == CurrentWeaponIndex || !Weapons.IsValidIndex(Index))
	{
		return;
	}
	DoSwitchWeapon(Index);
	if (!HasAuthority())
	{
		ServerSwitchWeapon(Index);
	}
}

void AZSCharacter::ServerSwitchWeapon_Implementation(int32 Index)
{
	if (Weapons.IsValidIndex(Index) && Index != CurrentWeaponIndex)
	{
		DoSwitchWeapon(Index);
	}
}

void AZSCharacter::DoSwitchWeapon(int32 Index)
{
	CurrentWeaponIndex = Index;
	bReloading = false;
	BurstShotsLeft = 0;
	Bloom = 0.f;
	if (const AZSWeapon* Weapon = GetCurrentWeapon())
	{
		EquipDuration = Weapon->GetStats().EquipTime * (HasPerk(EZSPerk::Quickhands) ? 0.75f : 1.f);
	}
	EquipEndTime = GetWorld()->GetTimeSeconds() + EquipDuration;
	UpdateWeaponVisibility();
}

void AZSCharacter::OnRep_CurrentWeapon()
{
	UpdateWeaponVisibility();
}

void AZSCharacter::RequestMelee()
{
	const float Now = GetWorld()->GetTimeSeconds();
	if (bIsDead || Now < MeleeReadyTime || IsMovementLocked())
	{
		return;
	}
	MeleeReadyTime = Now + 0.9f;
	MeleeAnimEnd = Now + 0.35f;
	FVector Origin;
	FRotator Aim;
	GetAimViewpoint(Origin, Aim);
	if (HasAuthority())
	{
		DoMelee(Origin, Aim.Vector());
	}
	else
	{
		ServerMelee(Origin, Aim.Vector());
	}
}

void AZSCharacter::ServerMelee_Implementation(FVector_NetQuantize Origin, FVector_NetQuantizeNormal Direction)
{
	const float Now = GetWorld()->GetTimeSeconds();
	if (Now < MeleeReadyTime - 0.25f)
	{
		return;
	}
	MeleeReadyTime = Now + 0.9f;
	FVector Start = Origin;
	if (FVector::DistSquared(Start, GetPawnViewLocation()) > FMath::Square(250.f))
	{
		Start = GetPawnViewLocation();
	}
	DoMelee(Start, Direction);
}

void AZSCharacter::DoMelee(const FVector& Origin, const FVector& Direction)
{
	FCollisionQueryParams Params(SCENE_QUERY_STAT(ZSMelee), false, this);
	for (AZSWeapon* Weapon : Weapons)
	{
		Params.AddIgnoredActor(Weapon);
	}
	FHitResult Hit;
	const FVector End = Origin + Direction.GetSafeNormal() * 170.f;
	const bool bHit = GetWorld()->SweepSingleByChannel(Hit, Origin, End, FQuat::Identity, ZS_TRACE_WEAPON, FCollisionShape::MakeSphere(22.f), Params);
	AZSCharacter* Victim = bHit ? Cast<AZSCharacter>(Hit.GetActor()) : nullptr;
	if (Victim && Victim->IsAlive())
	{
		// A hit from behind is an instant takedown.
		const bool bFromBehind = FVector::DotProduct(Victim->GetActorForwardVector(), Direction.GetSafeNormal2D()) > 0.5f;
		const bool bKilled = Victim->ApplyDamageFrom(bFromBehind ? 150.f : 60.f, Controller, this, false, Origin, TEXT("Melee"));
		if (AZSPlayerController* PC = GetZSController())
		{
			const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
			if (!GS || GS->AreEnemies(GetPlayerState(), Victim->GetPlayerState()))
			{
				PC->ClientHitMarker(false, bKilled);
			}
		}
	}
	MulticastMeleeFX(bHit ? FVector(Hit.ImpactPoint) : End, Victim != nullptr);
}

void AZSCharacter::MulticastMeleeFX_Implementation(FVector_NetQuantize HitLocation, bool bHitPlayer)
{
	if (bHitPlayer)
	{
		ZSFX::Impact(GetWorld(), HitLocation, (GetActorLocation() - HitLocation).GetSafeNormal(), true, false);
	}
}

void AZSCharacter::RequestGrenade()
{
	const float Now = GetWorld()->GetTimeSeconds();
	if (bIsDead || Grenades == 0 || Now < GrenadeReadyTime || IsMovementLocked())
	{
		return;
	}
	GrenadeReadyTime = Now + 1.f;
	GrenadeAnimEnd = Now + 0.4f;
	FVector Origin;
	FRotator Aim;
	GetAimViewpoint(Origin, Aim);
	const FVector Direction = (Aim + FRotator(7.f, 0.f, 0.f)).Vector();
	if (HasAuthority())
	{
		ServerThrowGrenade_Implementation(Origin, Direction);
	}
	else
	{
		ServerThrowGrenade(Origin, Direction);
	}
}

void AZSCharacter::ServerThrowGrenade_Implementation(FVector_NetQuantize Origin, FVector_NetQuantizeNormal Direction)
{
	if (Grenades == 0 || bIsDead)
	{
		return;
	}
	--Grenades;
	FVector Start = Origin;
	if (FVector::DistSquared(Start, GetPawnViewLocation()) > FMath::Square(250.f))
	{
		Start = GetPawnViewLocation();
	}
	FActorSpawnParameters Params;
	Params.Owner = this;
	Params.Instigator = this;
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	const FVector Dir = FVector(Direction).GetSafeNormal();
	if (AZSGrenade* Grenade = GetWorld()->SpawnActor<AZSGrenade>(AZSGrenade::StaticClass(), FTransform(Start + Dir * 50.f), Params))
	{
		Grenade->Launch(Dir * 1500.f + GetVelocity() * 0.5f);
	}
}

void AZSCharacter::RequestKillstreak()
{
	if (bIsDead)
	{
		return;
	}
	if (HasAuthority())
	{
		ServerActivateKillstreak_Implementation();
	}
	else
	{
		ServerActivateKillstreak();
	}
}

void AZSCharacter::ServerActivateKillstreak_Implementation()
{
	if (bIsDead || !Controller)
	{
		return;
	}
	if (AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
	{
		GM->ActivateKillstreak(Controller);
	}
}

void AZSCharacter::Scavenge()
{
	if (!HasAuthority() || bIsDead)
	{
		return;
	}
	for (AZSWeapon* Weapon : Weapons)
	{
		if (Weapon)
		{
			Weapon->AmmoReserve += Weapon->GetStats().MagSize;
		}
	}
	Grenades = FMath::Max<uint8>(Grenades, 1);
}

void AZSCharacter::SetInteractHeld(bool bHeld)
{
	bInteractHeld = bHeld;
	if (!HasAuthority())
	{
		ServerSetInteract(bHeld);
	}
}

void AZSCharacter::ServerSetInteract_Implementation(bool bHeld)
{
	bInteractHeld = bHeld;
}

void AZSCharacter::SetInteractState(float Progress, EZSInteract Type)
{
	InteractProgress = Progress;
	InteractType = Type;
}

// ============================================================================ firing

void AZSCharacter::GetAimViewpoint(FVector& OutOrigin, FRotator& OutRotation) const
{
	OutOrigin = GetPawnViewLocation();
	OutRotation = Controller ? Controller->GetControlRotation() : GetBaseAimRotation();
}

bool AZSCharacter::CanFireNow() const
{
	const AZSWeapon* Weapon = GetCurrentWeapon();
	const float Now = GetWorld()->GetTimeSeconds();
	if (bIsDead || !Weapon || IsMovementLocked())
	{
		return false;
	}
	if (bReloading || Now < EquipEndTime || Now < NextShotTime || bIsSprinting)
	{
		return false;
	}
	if (Now - SprintEndTime < Weapon->GetStats().SprintToFire)
	{
		return false;
	}
	return Now >= MeleeAnimEnd && Now >= GrenadeAnimEnd;
}

void AZSCharacter::TickWeapon(float DeltaSeconds)
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const float Now = GetWorld()->GetTimeSeconds();

	if (bReloading && Now >= ReloadEndTime)
	{
		bReloading = false;
		Weapon->FinishReload();
	}

	const bool bWantAds = bAimHeld && !bIsSprinting && Now >= MeleeAnimEnd && Now >= GrenadeAnimEnd;
	AdsAlpha = FMath::FInterpConstantTo(AdsAlpha, bWantAds ? 1.f : 0.f, DeltaSeconds, 1.f / FMath::Max(S.AdsTime, 0.05f));

	if (Now - LastShotTime > 0.08f)
	{
		Bloom = FMath::FInterpTo(Bloom, 0.f, DeltaSeconds, 6.f);
	}

	if (BurstShotsLeft > 0)
	{
		if (Weapon->AmmoInMag <= 0)
		{
			BurstShotsLeft = 0;
		}
		else if (CanFireNow())
		{
			FireShot();
		}
		return;
	}

	if (bTriggerHeld && CanFireNow())
	{
		if (Weapon->AmmoInMag <= 0)
		{
			if (!bSemiLatch)
			{
				bSemiLatch = true;
				if (Weapon->AmmoReserve > 0)
				{
					RequestReload();
				}
				else if (IsPlayerControlled())
				{
					ZSAudio::PlayDryFire(this);
				}
			}
		}
		else
		{
			switch (S.FireMode)
			{
			case EZSFireMode::Auto:
				FireShot();
				break;
			case EZSFireMode::Semi:
				if (!bSemiLatch)
				{
					bSemiLatch = true;
					FireShot();
				}
				break;
			case EZSFireMode::Burst:
				if (!bSemiLatch)
				{
					bSemiLatch = true;
					BurstShotsLeft = S.BurstCount;
					FireShot();
				}
				break;
			}
		}
	}
	if (!bTriggerHeld)
	{
		bSemiLatch = false;
	}

	// Auto-reload an empty mag once the gun is ready.
	if (Weapon->AmmoInMag == 0 && Weapon->AmmoReserve > 0 && !bReloading && Now >= NextShotTime && !bTriggerHeld)
	{
		RequestReload();
	}
}

void AZSCharacter::FireShot()
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const float Now = GetWorld()->GetTimeSeconds();

	Weapon->AmmoInMag = FMath::Max(0, Weapon->AmmoInMag - 1);
	NextShotTime = Now + 60.f / FMath::Max(S.RPM, 1.f);
	if (S.FireMode == EZSFireMode::Burst && BurstShotsLeft > 0)
	{
		--BurstShotsLeft;
		if (BurstShotsLeft == 0)
		{
			NextShotTime += S.BurstDelay;
		}
	}
	LastShotTime = Now;

	FVector Origin;
	FRotator Aim;
	GetAimViewpoint(Origin, Aim);
	const float Spread = GetSpreadDegrees();
	const FVector Forward = Aim.Vector();
	TArray<FVector> Directions;
	const int32 Pellets = FMath::Clamp(S.Pellets, 1, 8);
	for (int32 Pellet = 0; Pellet < Pellets; ++Pellet)
	{
		const float HalfAngle = Pellets > 1 ? S.PelletSpread * 0.5f + Spread * 0.25f : Spread * 0.5f;
		Directions.Add(FMath::VRandCone(Forward, FMath::DegreesToRadians(FMath::Max(HalfAngle, 0.001f))));
	}
	Bloom = FMath::Min(S.MaxBloom, Bloom + S.SpreadPerShot);

	if (IsPlayerControlled() && S.bProjectile)
	{
		Weapon->PlayMuzzleFlash(true);
		ZSAudio::PlayShot(this, Weapon->GetMuzzleLocation(true), Weapon->GetDef().Class, false, true);
	}
	else if (IsPlayerControlled())
	{
		// Instant local feedback; the server confirms hits.
		FCollisionQueryParams Params(SCENE_QUERY_STAT(ZSLocalShot), false, this);
		for (AZSWeapon* Owned : Weapons)
		{
			Params.AddIgnoredActor(Owned);
		}
		const FVector Muzzle = Weapon->GetMuzzleLocation(true);
		for (const FVector& Dir : Directions)
		{
			FVector End = Origin + Dir * S.MaxRange;
			FHitResult Hit;
			if (GetWorld()->LineTraceSingleByChannel(Hit, Origin, End, ZS_TRACE_WEAPON, Params))
			{
				const AZSCharacter* Victim = Cast<AZSCharacter>(Hit.GetActor());
				ZSFX::Impact(GetWorld(), Hit.ImpactPoint, Hit.ImpactNormal, Victim != nullptr, Victim && Victim->IsHeadHitbox(Hit.GetComponent()));
				End = Hit.ImpactPoint;
			}
			ZSFX::Tracer(GetWorld(), Muzzle, End);
		}
		Weapon->PlayMuzzleFlash(true);
		ZSAudio::PlayShot(this, Muzzle, Weapon->GetDef().Class, S.bSuppressed, true);
	}

	if (HasAuthority())
	{
		ProcessShot(Origin, Directions);
	}
	else
	{
		TArray<FVector_NetQuantizeNormal> NetDirections;
		for (const FVector& Dir : Directions)
		{
			NetDirections.Add(Dir);
		}
		ServerFire(Origin, NetDirections);
	}
	ApplyRecoil();
}

void AZSCharacter::ServerFire_Implementation(FVector_NetQuantize Origin, const TArray<FVector_NetQuantizeNormal>& Directions)
{
	TArray<FVector> Dirs;
	for (int32 Index = 0; Index < Directions.Num() && Index < 8; ++Index)
	{
		Dirs.Add(FVector(Directions[Index]).GetSafeNormal());
	}
	ProcessShot(Origin, Dirs);
}

void AZSCharacter::ProcessShot(const FVector& InOrigin, const TArray<FVector>& Directions)
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon || bIsDead || Directions.Num() == 0)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	FVector Origin = InOrigin;
	if (!IsLocallyControlled())
	{
		if (Weapon->AmmoInMag <= 0)
		{
			ClientSyncAmmo(CurrentWeaponIndex, Weapon->AmmoInMag, Weapon->AmmoReserve);
			return;
		}
		Weapon->AmmoInMag--;
		const FVector Eye = GetPawnViewLocation();
		if (FVector::DistSquared(Origin, Eye) > FMath::Square(250.f))
		{
			Origin = Eye;
		}
	}

	if (S.bProjectile)
	{
		// Launchers: the round is a real actor that flies and explodes on impact.
		const FVector Dir = Directions[0].GetSafeNormal();
		const FTransform SpawnTransform(Dir.Rotation(), Origin + Dir * 70.f);
		if (AZSRocket* Rocket = GetWorld()->SpawnActorDeferred<AZSRocket>(AZSRocket::StaticClass(), SpawnTransform, this, this, ESpawnActorCollisionHandlingMethod::AlwaysSpawn))
		{
			Rocket->Launch(Dir, S.ProjectileSpeed, S.ProjectileGravity, S.BlastRadius, S.Damage, Weapon->GetDisplayName());
			Rocket->FinishSpawning(SpawnTransform);
		}
		const AZSGameState* LaunchGS = GetWorld()->GetGameState<AZSGameState>();
		LastLoudShotTime = LaunchGS ? LaunchGS->GetServerWorldTimeSeconds() : GetWorld()->GetTimeSeconds();
		MulticastShotFX(TArray<FVector_NetQuantize>(), 0);
		return;
	}

	FCollisionQueryParams Params(SCENE_QUERY_STAT(ZSServerShot), false, this);
	for (AZSWeapon* Owned : Weapons)
	{
		Params.AddIgnoredActor(Owned);
	}

	struct FPending
	{
		float Damage = 0.f;
		bool bHead = false;
	};
	TMap<AZSCharacter*, FPending> Victims;
	TArray<FVector_NetQuantize> Ends;
	uint8 FleshMask = 0;

	for (int32 Index = 0; Index < Directions.Num(); ++Index)
	{
		const FVector End = Origin + Directions[Index] * S.MaxRange;
		FHitResult Hit;
		if (GetWorld()->LineTraceSingleByChannel(Hit, Origin, End, ZS_TRACE_WEAPON, Params))
		{
			Ends.Add(Hit.ImpactPoint);
			if (AZSCharacter* Victim = Cast<AZSCharacter>(Hit.GetActor()))
			{
				FleshMask |= (1 << Index);
				const float Distance = FVector::Distance(Origin, Hit.ImpactPoint);
				const float Alpha = FMath::Clamp((Distance - S.RangeStart) / FMath::Max(S.RangeEnd - S.RangeStart, 1.f), 0.f, 1.f);
				float Damage = FMath::Lerp(S.Damage, S.MinDamage, Alpha);
				const bool bHead = Victim->IsHeadHitbox(Hit.GetComponent());
				if (bHead)
				{
					Damage *= S.HeadMult;
				}
				else if (Hit.GetComponent() == Victim->LegHitbox)
				{
					Damage *= 0.9f;
				}
				FPending& Pending = Victims.FindOrAdd(Victim);
				Pending.Damage += Damage;
				Pending.bHead |= bHead;
			}
		}
		else
		{
			Ends.Add(End);
		}
	}

	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	AZSPlayerController* PC = GetZSController();
	for (const TPair<AZSCharacter*, FPending>& Pair : Victims)
	{
		AZSCharacter* Victim = Pair.Key;
		if (!Victim->IsAlive())
		{
			continue;
		}
		const bool bEnemy = !GS || GS->AreEnemies(GetPlayerState(), Victim->GetPlayerState());
		const bool bKilled = Victim->ApplyDamageFrom(Pair.Value.Damage, Controller, Weapon, Pair.Value.bHead, Origin, Weapon->GetDisplayName());
		if (PC && bEnemy)
		{
			PC->ClientHitMarker(Pair.Value.bHead, bKilled);
		}
	}

	if (!S.bSuppressed)
	{
		LastLoudShotTime = GS ? GS->GetServerWorldTimeSeconds() : GetWorld()->GetTimeSeconds();
	}
	MulticastShotFX(Ends, FleshMask);
}

void AZSCharacter::MulticastShotFX_Implementation(const TArray<FVector_NetQuantize>& Ends, uint8 FleshMask)
{
	if (GetNetMode() == NM_DedicatedServer || (IsLocallyControlled() && IsPlayerControlled()))
	{
		return; // the shooter already played these locally
	}
	AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const FVector Muzzle = Weapon->GetMuzzleLocation(false);
	Weapon->PlayMuzzleFlash(false);
	ZSAudio::PlayShot(this, Muzzle, Weapon->GetDef().Class, S.bSuppressed, false);
	for (int32 Index = 0; Index < Ends.Num(); ++Index)
	{
		ZSFX::Tracer(GetWorld(), Muzzle, Ends[Index]);
		if (FVector::Distance(Muzzle, Ends[Index]) < S.MaxRange * 0.97f)
		{
			ZSFX::Impact(GetWorld(), Ends[Index], (Muzzle - FVector(Ends[Index])).GetSafeNormal(), (FleshMask & (1 << Index)) != 0, false);
		}
	}
}

void AZSCharacter::ApplyRecoil()
{
	const AZSWeapon* Weapon = GetCurrentWeapon();
	if (!Weapon)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const float Multiplier = FMath::Lerp(1.15f, 1.f, AdsAlpha) * (bIsCrouched ? 0.85f : 1.f) * (IsPlayerControlled() ? 1.f : 0.5f);
	const float Vertical = S.RecoilV * Multiplier * FMath::FRandRange(0.85f, 1.15f);
	// A learnable side-to-side drift plus a little noise, like a CoD spray pattern.
	const float Drift = FMath::Sin(ShotsInSpray * 0.55f) * 0.6f;
	const float Horizontal = (FMath::FRandRange(-1.f, 1.f) * 0.6f + Drift) * S.RecoilH * Multiplier;
	PendingRecoil.Pitch += Vertical;
	PendingRecoil.Yaw += Horizontal;
	RecoilAccumPitch += Vertical;
	RecoverRemaining = 0.f;
	KickBack = FMath::Min(KickBack + 1.f, 3.f);
	++ShotsInSpray;
}

void AZSCharacter::TickRecoil(float DeltaSeconds)
{
	if (!PendingRecoil.IsNearlyZero(0.001f))
	{
		const FRotator Step = PendingRecoil * FMath::Min(1.f, DeltaSeconds * 22.f);
		PendingRecoil -= Step;
		AddLook(Step.Yaw, Step.Pitch);
	}
	const float Now = GetWorld()->GetTimeSeconds();
	const AZSWeapon* Weapon = GetCurrentWeapon();
	if (Now - LastShotTime > 0.15f && RecoilAccumPitch > 0.f)
	{
		RecoverRemaining = RecoilAccumPitch * (Weapon ? Weapon->GetStats().Recovery : 0.5f);
		RecoilAccumPitch = 0.f;
		ShotsInSpray = 0;
	}
	if (RecoverRemaining > 0.01f)
	{
		const float Step = RecoverRemaining * FMath::Min(1.f, DeltaSeconds * 7.f);
		RecoverRemaining -= Step;
		AddLook(0.f, -Step);
	}
}

// ============================================================================ damage / death

bool AZSCharacter::ApplyDamageFrom(float Amount, AController* InstigatorController, AActor* Causer, bool bHeadshot, const FVector& FromLocation, const FString& WeaponName)
{
	if (!HasAuthority() || bIsDead || Amount <= 0.f)
	{
		return false;
	}
	if (const AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
	{
		if (!GM->CanDamage(InstigatorController, this))
		{
			return false;
		}
	}
	if (Causer && Causer->ActorHasTag(ZS::ExplosiveTag()) && HasPerk(EZSPerk::FlakJacket))
	{
		Amount *= 0.5f;
	}
	if (const AZSPlayerState* AttackerPS = InstigatorController ? InstigatorController->GetPlayerState<AZSPlayerState>() : nullptr)
	{
		if (AttackerPS->HasPerk(EZSPerk::Recon) && InstigatorController != Controller)
		{
			const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
			SpottedUntil = (GS ? GS->GetServerWorldTimeSeconds() : GetWorld()->GetTimeSeconds()) + 4.f;
		}
	}
	const float Now = GetWorld()->GetTimeSeconds();
	Health = FMath::Max(0.f, Health - Amount);
	LastDamageTime = Now;
	if (InstigatorController && InstigatorController != Controller)
	{
		LastAttacker = InstigatorController;
		RecentDamagers.Add(InstigatorController, Now);
	}
	if (AZSPlayerController* PC = GetZSController())
	{
		PC->ClientDamageTaken(FromLocation, Amount);
	}
	if (Health <= 0.f)
	{
		Die(InstigatorController, WeaponName, bHeadshot);
		return true;
	}
	return false;
}

void AZSCharacter::Kill(AController* Killer, const FString& WeaponName)
{
	if (HasAuthority() && !bIsDead)
	{
		Health = 0.f;
		Die(Killer, WeaponName, false);
	}
}

void AZSCharacter::Die(AController* Killer, const FString& WeaponName, bool bHeadshot)
{
	if (bIsDead)
	{
		return;
	}
	bIsDead = true;
	const float Now = GetWorld()->GetTimeSeconds();
	TArray<AController*> Assisters;
	for (const TPair<TWeakObjectPtr<AController>, float>& Pair : RecentDamagers)
	{
		AController* Damager = Pair.Key.Get();
		if (Damager && Damager != Killer && Now - Pair.Value < 8.f)
		{
			Assisters.Add(Damager);
		}
	}
	if (AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
	{
		GM->OnCharacterKilled(this, Killer, WeaponName, bHeadshot, Assisters);
	}
	OnRep_IsDead();
	DetachFromControllerPendingDestroy();
	SetLifeSpan(4.f);
}

void AZSCharacter::OnRep_IsDead()
{
	if (!bIsDead)
	{
		return;
	}
	bTriggerHeld = false;
	GetCapsuleComponent()->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	HeadHitbox->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	BodyHitbox->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	LegHitbox->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	GetCharacterMovement()->StopMovementImmediately();
	GetCharacterMovement()->DisableMovement();
	for (UStaticMeshComponent* Part : BodyParts)
	{
		if (Part)
		{
			Part->SetHiddenInGame(true);
		}
	}
	for (AZSWeapon* Weapon : Weapons)
	{
		if (Weapon)
		{
			Weapon->SetShown(false);
		}
	}
	ZSFX::Eliminated(GetWorld(), GetActorLocation(), OutfitColor);
}

// ============================================================================ loadout & visuals

void AZSCharacter::EquipLoadout(const FZSLoadout& Loadout, bool bSingleWeapon)
{
	if (!HasAuthority())
	{
		return;
	}
	for (AZSWeapon* Weapon : Weapons)
	{
		if (Weapon)
		{
			Weapon->Destroy();
		}
	}
	Weapons.Reset();
	TArray<FZSWeaponBuild> Builds;
	if (bSingleWeapon)
	{
		// Gun Game: just the one gun, whichever kind it is.
		const FZSWeaponDef* Def = ZSWeaponDB::FindWeapon(Loadout.Primary.WeaponId);
		Builds.Add(ZSWeaponDB::Sanitize(Loadout.Primary, Def && Def->bSecondary));
	}
	else
	{
		Builds.Add(ZSWeaponDB::Sanitize(Loadout.Primary, false));
		Builds.Add(ZSWeaponDB::Sanitize(Loadout.Secondary, true));
	}
	for (const FZSWeaponBuild& Build : Builds)
	{
		FActorSpawnParameters Params;
		Params.Owner = this;
		Params.Instigator = this;
		Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		AZSWeapon* Weapon = GetWorld()->SpawnActor<AZSWeapon>(AZSWeapon::StaticClass(), GetActorTransform(), Params);
		if (!Weapon)
		{
			continue;
		}
		Weapon->AttachToActor(this, FAttachmentTransformRules::SnapToTargetNotIncludingScale);
		Weapon->SetBuild(Build);
		Weapons.Add(Weapon);
	}
	CurrentWeaponIndex = 0;
	bReloading = false;
	Grenades = HasPerk(EZSPerk::Tactician) ? 3 : 2;
	if (const AZSWeapon* Primary = GetCurrentWeapon())
	{
		EquipDuration = Primary->GetStats().EquipTime;
	}
	EquipEndTime = GetWorld()->GetTimeSeconds() + EquipDuration;
	AttachWeapons();
	UpdateWeaponVisibility();
}

void AZSCharacter::OnRep_Weapons()
{
	AttachWeapons();
	UpdateWeaponVisibility();
}

void AZSCharacter::AttachWeapons()
{
	for (AZSWeapon* Weapon : Weapons)
	{
		if (Weapon)
		{
			Weapon->AttachToCharacter(ViewmodelAnchor, ThirdPersonWeaponAnchor, OutfitColor, GloveColor, SkinColor);
		}
	}
}

void AZSCharacter::UpdateWeaponVisibility()
{
	for (int32 Index = 0; Index < Weapons.Num(); ++Index)
	{
		if (Weapons[Index])
		{
			Weapons[Index]->SetShown(Index == CurrentWeaponIndex && !bIsDead);
		}
	}
}

void AZSCharacter::RefreshAppearance()
{
	AppearanceTeam = GetTeam();
	const AZSPlayerState* PS = GetZSPlayerState();
	const int32 Id = PS ? FMath::Abs(PS->GetPlayerId()) : 0;
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();

	static const FLinearColor FreeForAll[] = {
		FLinearColor(1.f, 0.3f, 0.5f), FLinearColor(0.2f, 0.8f, 0.9f), FLinearColor(0.95f, 0.75f, 0.1f), FLinearColor(0.5f, 0.3f, 0.95f),
		FLinearColor(0.3f, 0.85f, 0.35f), FLinearColor(1.f, 0.5f, 0.1f), FLinearColor(0.9f, 0.9f, 0.95f), FLinearColor(0.85f, 0.15f, 0.15f),
	};
	static const FLinearColor Skins[] = {
		FLinearColor(0.98f, 0.76f, 0.6f), FLinearColor(0.85f, 0.6f, 0.42f), FLinearColor(0.6f, 0.4f, 0.26f),
		FLinearColor(0.4f, 0.25f, 0.15f), FLinearColor(0.25f, 0.15f, 0.09f),
	};
	const bool bTeams = GS && GS->IsTeamMode() && AppearanceTeam >= 0;
	OutfitColor = bTeams ? ZS::TeamColor(AppearanceTeam) : FreeForAll[Id % UE_ARRAY_COUNT(FreeForAll)];
	SkinColor = Skins[(Id * 7 + 3) % UE_ARRAY_COUNT(Skins)];
	GloveColor = FLinearColor(0.08f, 0.08f, 0.09f);
	BuildBody();
	AttachWeapons();
	UpdateWeaponVisibility();
}

void AZSCharacter::BuildBody()
{
	for (UStaticMeshComponent* Part : BodyParts)
	{
		if (Part)
		{
			Part->DestroyComponent();
		}
	}
	BodyParts.Reset();

	UZSArt* Art = UZSArt::Get(this);
	if (!Art)
	{
		return;
	}
	const AZSPlayerState* PS = GetZSPlayerState();
	const int32 Id = PS ? FMath::Abs(PS->GetPlayerId()) : 0;
	static const FLinearColor Hair[] = {
		FLinearColor(0.08f, 0.05f, 0.03f), FLinearColor(0.45f, 0.25f, 0.08f), FLinearColor(0.95f, 0.8f, 0.35f),
		FLinearColor(0.8f, 0.15f, 0.1f), FLinearColor(0.2f, 0.6f, 1.f), FLinearColor(1.f, 0.4f, 0.8f),
	};
	const FLinearColor HairColor = Hair[(Id * 5 + 1) % UE_ARRAY_COUNT(Hair)];
	const FLinearColor Pants = FLinearColor(0.12f, 0.13f, 0.18f);
	const FLinearColor Accent = OutfitColor * 0.45f + FLinearColor(0.05f, 0.05f, 0.05f);
	const FLinearColor Dark = FLinearColor(0.06f, 0.06f, 0.07f);
	const int32 Style = Id % 3;

	auto Add = [&](USceneComponent* Parent, EZSShape Shape, const FVector& Location, const FVector& Size, const FLinearColor& Color, const FRotator& Rotation = FRotator::ZeroRotator)
	{
		UStaticMeshComponent* Part = Art->MakePart(this, Parent, Shape, Location, Size, Rotation, Color);
		Part->SetOwnerNoSee(true);
		Part->bCastHiddenShadow = true;
		BodyParts.Add(Part);
	};

	// Legs and boots
	for (USceneComponent* Leg : { LegPivotL.Get(), LegPivotR.Get() })
	{
		Add(Leg, EZSShape::Cylinder, FVector(0.f, 0.f, -40.f), FVector(17.f, 17.f, 80.f), Pants);
		Add(Leg, EZSShape::Cube, FVector(5.f, 0.f, -82.f), FVector(28.f, 18.f, 14.f), Dark);
	}
	// Torso
	Add(UpperBody, EZSShape::Cube, FVector(0.f, 0.f, 95.f), FVector(26.f, 40.f, 18.f), Pants);
	Add(UpperBody, EZSShape::Cube, FVector(0.f, 0.f, 104.f), FVector(28.f, 42.f, 5.f), Dark);
	Add(UpperBody, EZSShape::Cube, FVector(0.f, 0.f, 128.f), FVector(28.f, 44.f, 46.f), OutfitColor);
	Add(UpperBody, EZSShape::Cube, FVector(8.f, 0.f, 126.f), FVector(14.f, 36.f, 34.f), Accent);
	Add(UpperBody, EZSShape::Cube, FVector(-21.f, 0.f, 128.f), FVector(14.f, 32.f, 36.f), Accent * 0.8f);
	Add(UpperBody, EZSShape::Cylinder, FVector(0.f, 0.f, 153.f), FVector(14.f, 14.f, 10.f), SkinColor);
	// Big stylised head (follows aim pitch)
	Add(AimPivot, EZSShape::Sphere, FVector(2.f, 0.f, 30.f), FVector(40.f, 38.f, 40.f), SkinColor);
	Add(AimPivot, EZSShape::Sphere, FVector(-2.f, 0.f, 39.f), FVector(43.f, 41.f, 26.f), HairColor);
	Add(AimPivot, EZSShape::Sphere, FVector(19.f, 7.f, 31.f), FVector(5.f, 5.f, 7.f), Dark);
	Add(AimPivot, EZSShape::Sphere, FVector(19.f, -7.f, 31.f), FVector(5.f, 5.f, 7.f), Dark);
	if (Style == 0)
	{
		Add(AimPivot, EZSShape::Cube, FVector(14.f, 0.f, 38.f), FVector(10.f, 40.f, 6.f), Accent); // headband
	}
	else if (Style == 1)
	{
		Add(AimPivot, EZSShape::Cube, FVector(18.f, 0.f, 46.f), FVector(16.f, 34.f, 3.f), OutfitColor); // cap brim
		Add(AimPivot, EZSShape::Sphere, FVector(-1.f, 0.f, 43.f), FVector(42.f, 40.f, 22.f), OutfitColor);
	}
	else
	{
		Add(AimPivot, EZSShape::Cube, FVector(20.f, 0.f, 31.f), FVector(4.f, 30.f, 8.f), Dark); // shades
	}
}

// ============================================================================ tick

void AZSCharacter::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	if (bIsDead)
	{
		return;
	}
	const bool bLocal = IsLocallyControlled();
	TickMovementState(DeltaSeconds);
	if (bLocal)
	{
		TickWeapon(DeltaSeconds);
		TickRecoil(DeltaSeconds);
	}
	if (HasAuthority())
	{
		TickServer(DeltaSeconds);
	}
	if (GetNetMode() != NM_DedicatedServer && AppearanceTeam != GetTeam())
	{
		RefreshAppearance();
	}
	TickBodyAnimation(DeltaSeconds);
	if (bLocal && IsPlayerControlled())
	{
		TickViewmodel(DeltaSeconds);
	}
}

void AZSCharacter::TickMovementState(float DeltaSeconds)
{
	const float Now = GetWorld()->GetTimeSeconds();
	if (SlideEndTime > 0.f && Now >= SlideEndTime)
	{
		EndSlide();
	}
	if (IsLocallyControlled() && bIsSprinting)
	{
		bool bForward;
		if (IsPlayerControlled())
		{
			bForward = MoveInput.Y > 0.35f;
		}
		else
		{
			const FVector Accel = GetCharacterMovement()->GetCurrentAcceleration();
			bForward = Accel.SizeSquared() > 1.f && FVector::DotProduct(Accel.GetSafeNormal2D(), GetActorForwardVector()) > 0.55f;
		}
		if (!bForward || bIsCrouched || IsMovementLocked())
		{
			RequestSprint(false);
		}
	}
}

void AZSCharacter::TickServer(float DeltaSeconds)
{
	const float Now = GetWorld()->GetTimeSeconds();
	if (Health < MaxHealth && Now - LastDamageTime > 4.5f)
	{
		Health = FMath::Min(MaxHealth, Health + 40.f * DeltaSeconds);
		RecentDamagers.Reset();
	}
	if (!IsLocallyControlled() && bReloading && Now >= ReloadEndTime)
	{
		bReloading = false;
		if (AZSWeapon* Weapon = GetCurrentWeapon())
		{
			Weapon->FinishReload();
			ClientSyncAmmo(CurrentWeaponIndex, Weapon->AmmoInMag, Weapon->AmmoReserve);
		}
	}
	if (GetActorLocation().Z < -8000.f)
	{
		Kill(nullptr, TEXT("Out of Bounds"));
	}
}

void AZSCharacter::TickBodyAnimation(float DeltaSeconds)
{
	const float HalfHeight = GetCapsuleComponent()->GetScaledCapsuleHalfHeight();
	BodyRoot->SetRelativeLocation(FVector(0.f, 0.f, -HalfHeight));
	CrouchBlend = FMath::FInterpTo(CrouchBlend, bIsCrouched ? 1.f : 0.f, DeltaSeconds, 14.f);
	UpperBody->SetRelativeLocation(FVector(0.f, 0.f, -58.f * CrouchBlend));
	const float LegScale = 1.f - 0.6f * CrouchBlend;
	LegPivotL->SetRelativeScale3D(FVector(1.f, 1.f, LegScale));
	LegPivotR->SetRelativeScale3D(FVector(1.f, 1.f, LegScale));

	const float Speed = GetVelocity().Size2D();
	const bool bGrounded = GetCharacterMovement()->IsMovingOnGround();
	WalkPhase += DeltaSeconds * Speed / 60.f;
	const float Swing = bGrounded ? FMath::Sin(WalkPhase) * 38.f * FMath::Clamp(Speed / 350.f, 0.f, 1.f) : 22.f;
	LegPivotL->SetRelativeRotation(FRotator(Swing, 0.f, 0.f));
	LegPivotR->SetRelativeRotation(FRotator(-Swing, 0.f, 0.f));

	const float AimPitch = FMath::Clamp(FRotator::NormalizeAxis(GetBaseAimRotation().Pitch), -70.f, 70.f);
	AimPivot->SetRelativeRotation(FRotator(AimPitch, 0.f, 0.f));

	FRotator Pose = FRotator::ZeroRotator;
	if (bIsSprinting)
	{
		Pose = FRotator(-35.f, 25.f, 0.f);
	}
	else if (bReloading)
	{
		Pose = FRotator(-20.f, 0.f, 30.f);
	}
	ThirdPersonWeaponAnchor->SetRelativeRotation(FMath::RInterpTo(ThirdPersonWeaponAnchor->GetRelativeRotation(), Pose, DeltaSeconds, 10.f));

	// Eye height measured from the feet, smoothed through crouch and slide.
	const float TargetEye = IsSliding() ? CrouchEye - 12.f : FMath::Lerp(StandEye, CrouchEye, CrouchBlend);
	EyeHeight = FMath::FInterpTo(EyeHeight, TargetEye, DeltaSeconds, 18.f);
	FirstPersonCamera->SetRelativeLocation(FVector(0.f, 0.f, -HalfHeight + EyeHeight));
}

void AZSCharacter::TickViewmodel(float DeltaSeconds)
{
	AZSWeapon* Weapon = GetCurrentWeapon();
	AZSPlayerController* PC = GetZSController();
	if (!Weapon || !PC)
	{
		return;
	}
	const FZSWeaponStats& S = Weapon->GetStats();
	const FZSWeaponModel& Model = Weapon->GetDef().Model;
	const float Now = GetWorld()->GetTimeSeconds();
	const float Ads = ZS::Smooth(AdsAlpha);

	FVector Location = FMath::Lerp(Model.HipOffset, FVector(S.EyeRelief, 0.f, -S.SightZ), Ads);
	FRotator Rotation = FRotator::ZeroRotator;

	SprintBlend = FMath::FInterpTo(SprintBlend, bIsSprinting ? 1.f : 0.f, DeltaSeconds, 9.f);
	Location += FVector(-6.f, -8.f, -5.f) * SprintBlend;
	Rotation += FRotator(-22.f, 32.f, -14.f) * SprintBlend;

	if (bReloading)
	{
		const float Dip = FMath::Sin(GetReloadProgress() * PI);
		Location += FVector(0.f, -3.f, -9.f) * Dip;
		Rotation += FRotator(-18.f, 0.f, 38.f) * Dip;
	}

	const float Equip = FMath::Clamp((EquipEndTime - Now) / FMath::Max(EquipDuration, 0.05f), 0.f, 1.f);
	Location += FVector(0.f, 0.f, -28.f) * Equip;
	Rotation += FRotator(-45.f, 0.f, 0.f) * Equip;

	const float Melee = FMath::Clamp((MeleeAnimEnd - Now) / 0.35f, 0.f, 1.f);
	Location += FVector(12.f, -10.f, 4.f) * FMath::Sin(Melee * PI);
	Rotation += FRotator(0.f, -25.f, -40.f) * FMath::Sin(Melee * PI);

	const float Throw = FMath::Clamp((GrenadeAnimEnd - Now) / 0.4f, 0.f, 1.f);
	Location += FVector(0.f, 0.f, -20.f) * FMath::Sin(Throw * PI);

	// Walk bob
	const float Speed = GetVelocity().Size2D();
	if (GetCharacterMovement()->IsMovingOnGround() && Speed > 10.f)
	{
		BobTime += DeltaSeconds * Speed / (bIsSprinting ? 52.f : 72.f);
	}
	const float BobAmount = FMath::Clamp(Speed / 450.f, 0.f, 1.f) * (1.f - 0.85f * Ads) * (bIsSprinting ? 2.f : 1.f);
	Location += FVector(0.f, FMath::Sin(BobTime) * 0.9f, -FMath::Abs(FMath::Cos(BobTime)) * 0.9f) * BobAmount;

	// Look sway and recoil kick
	Sway = FMath::RInterpTo(Sway, FRotator::ZeroRotator, DeltaSeconds, 8.f);
	Rotation += Sway * (1.f - 0.7f * Ads);
	KickBack = FMath::FInterpTo(KickBack, 0.f, DeltaSeconds, 16.f);
	Location.X -= KickBack * FMath::Lerp(2.5f, 1.f, Ads);
	Rotation.Pitch += KickBack * FMath::Lerp(1.8f, 0.6f, Ads);

	ViewmodelAnchor->SetRelativeLocationAndRotation(Location, Rotation);

	// Field of view: zoom through the optic, widen slightly while sprinting.
	const float BaseFov = PC->GetUserSettings().FieldOfView;
	const float Zoom = FMath::Lerp(1.f, S.Zoom, Ads);
	float Fov = FMath::RadiansToDegrees(2.f * FMath::Atan(FMath::Tan(FMath::DegreesToRadians(BaseFov * 0.5f)) / Zoom));
	Fov += SprintBlend * 6.f * (1.f - Ads);
	FirstPersonCamera->SetFieldOfView(Fov);

	Weapon->SetFirstPersonHidden(IsScoped());
}
