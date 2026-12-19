#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Character.h"
#include "InputActionValue.h"
#include "Core/ZSTypes.h"
#include "ZSCharacter.generated.h"

class UCameraComponent;
class USphereComponent;
class UCapsuleComponent;
class UStaticMeshComponent;
class AZSWeapon;
class AZSPlayerState;
class AZSPlayerController;

/** What the interact button is doing right now (Search & Destroy). */
UENUM()
enum class EZSInteract : uint8
{
	None,
	Plant,
	Defuse
};

/**
 * The player body. First-person camera + viewmodel for the owner, a chunky stylised body
 * built from primitives for everyone else. All gunplay (hitscan, spread, recoil, ADS,
 * sprint-to-fire, reload, swap, melee, grenades) runs here: the controlling machine
 * predicts and plays effects instantly, the server re-traces and applies damage.
 * Bots drive the exact same API as players.
 */
UCLASS()
class AZSCharacter : public ACharacter
{
	GENERATED_BODY()

public:
	AZSCharacter(const FObjectInitializer& ObjectInitializer);

	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void SetupPlayerInputComponent(UInputComponent* PlayerInputComponent) override;
	virtual void PossessedBy(AController* NewController) override;
	virtual void OnRep_PlayerState() override;
	virtual void Destroyed() override;
	virtual FVector GetPawnViewLocation() const override;
	virtual bool CanJumpInternal_Implementation() const override;

	// ---- Loadout (server) ------------------------------------------------
	/** bSingleWeapon: only the primary build, which may be any weapon (Gun Game). */
	void EquipLoadout(const FZSLoadout& Loadout, bool bSingleWeapon = false);
	/** Scavenger: a magazine back for every gun and a grenade. */
	void Scavenge();

	// ---- Actions: called by player input and by bots on the controlling machine ----
	void SetTriggerHeld(bool bHeld);
	void SetAimHeld(bool bHeld);
	void RequestReload();
	/** -1 toggles between primary and secondary. */
	void RequestSwitchWeapon(int32 Index);
	void RequestSprint(bool bOn);
	void RequestCrouch();
	void RequestJump();
	void RequestMelee();
	void RequestGrenade();
	/** Calls in the newest earned killstreak. */
	void RequestKillstreak();
	void SetInteractHeld(bool bHeld);
	void AddLook(float YawDegrees, float PitchDegrees);

	// ---- Queries ----------------------------------------------------------
	bool IsAlive() const { return !bIsDead; }
	int32 GetTeam() const;
	AZSPlayerState* GetZSPlayerState() const;
	AZSWeapon* GetCurrentWeapon() const;
	AZSWeapon* GetWeapon(int32 Index) const;
	int32 GetCurrentWeaponIndex() const { return CurrentWeaponIndex; }
	bool IsSprinting() const { return bIsSprinting; }
	bool IsAiming() const { return bIsAiming; }
	bool IsSliding() const;
	float GetSlideSpeed() const;
	bool IsReloading() const { return bReloading; }
	float GetReloadProgress() const;
	float GetAdsAlpha() const { return AdsAlpha; }
	float GetSpreadDegrees() const;
	float GetHealth() const { return Health; }
	float GetMaxHealth() const { return MaxHealth; }
	bool IsScoped() const;
	int32 GetGrenades() const { return Grenades; }
	float GetInteractProgress() const { return InteractProgress; }
	EZSInteract GetInteractType() const { return InteractType; }
	bool WantsInteract() const { return bInteractHeld; }
	bool IsMovementLocked() const;
	float GetWeaponMoveMultiplier() const;
	float GetSpawnTime() const { return SpawnTime; }
	/** Server world time of the last unsuppressed shot (enemies show on radar). */
	float GetLastLoudShotTime() const { return LastLoudShotTime; }
	bool IsHeadHitbox(const UPrimitiveComponent* Component) const;
	USceneComponent* GetFlagAnchor() const { return FlagAnchor; }
	FLinearColor GetOutfitColor() const { return OutfitColor; }
	float GetLastDamageTime() const { return LastDamageTime; }
	AController* GetLastAttacker() const { return LastAttacker.Get(); }
	bool HasPerk(EZSPerk Perk) const;
	/** Recon: marked on the enemy radar until this server time. */
	float GetSpottedUntil() const { return SpottedUntil; }

	// ---- Server-side game hooks ------------------------------------------
	/** Returns true if this hit killed the character. */
	bool ApplyDamageFrom(float Amount, AController* InstigatorController, AActor* Causer, bool bHeadshot, const FVector& FromLocation, const FString& WeaponName);
	void Kill(AController* Killer, const FString& WeaponName);
	void SetInteractState(float Progress, EZSInteract Type);

	float SprintSpeed = 720.f;

protected:
	// ---- Components ----------------------------------------------------------
	UPROPERTY(VisibleAnywhere)
	TObjectPtr<UCameraComponent> FirstPersonCamera;

	UPROPERTY()
	TObjectPtr<USceneComponent> ViewmodelAnchor;

	UPROPERTY()
	TObjectPtr<USceneComponent> BodyRoot;

	UPROPERTY()
	TObjectPtr<USceneComponent> UpperBody;

	UPROPERTY()
	TObjectPtr<USceneComponent> AimPivot;

	UPROPERTY()
	TObjectPtr<USceneComponent> ThirdPersonWeaponAnchor;

	UPROPERTY()
	TObjectPtr<USceneComponent> LegPivotL;

	UPROPERTY()
	TObjectPtr<USceneComponent> LegPivotR;

	UPROPERTY()
	TObjectPtr<USceneComponent> FlagAnchor;

	UPROPERTY()
	TObjectPtr<USphereComponent> HeadHitbox;

	UPROPERTY()
	TObjectPtr<UCapsuleComponent> BodyHitbox;

	UPROPERTY()
	TObjectPtr<UCapsuleComponent> LegHitbox;

	UPROPERTY()
	TArray<TObjectPtr<UStaticMeshComponent>> BodyParts;

	// ---- Replicated state -------------------------------------------------
	UPROPERTY(ReplicatedUsing = OnRep_Weapons)
	TArray<TObjectPtr<AZSWeapon>> Weapons;

	UPROPERTY(ReplicatedUsing = OnRep_CurrentWeapon)
	int32 CurrentWeaponIndex = 0;

	UPROPERTY(Replicated)
	float Health = 100.f;

	UPROPERTY(ReplicatedUsing = OnRep_IsDead)
	bool bIsDead = false;

	UPROPERTY(Replicated)
	bool bIsSprinting = false;

	UPROPERTY(Replicated)
	bool bIsAiming = false;

	UPROPERTY(Replicated)
	bool bReloading = false;

	UPROPERTY(Replicated)
	uint8 Grenades = 2;

	UPROPERTY(Replicated)
	float InteractProgress = 0.f;

	UPROPERTY(Replicated)
	EZSInteract InteractType = EZSInteract::None;

	UPROPERTY(Replicated)
	float LastLoudShotTime = -100.f;

	UPROPERTY(Replicated)
	float SpottedUntil = 0.f;

	UFUNCTION() void OnRep_Weapons();
	UFUNCTION() void OnRep_CurrentWeapon();
	UFUNCTION() void OnRep_IsDead();

	// ---- RPCs ----------------------------------------------------------------
	UFUNCTION(Server, Reliable)
	void ServerFire(FVector_NetQuantize Origin, const TArray<FVector_NetQuantizeNormal>& Directions);

	UFUNCTION(NetMulticast, Unreliable)
	void MulticastShotFX(const TArray<FVector_NetQuantize>& Ends, uint8 FleshMask);

	UFUNCTION(Server, Reliable)
	void ServerSetSprint(bool bOn);

	UFUNCTION(Server, Reliable)
	void ServerSetAim(bool bOn);

	UFUNCTION(Server, Reliable)
	void ServerReload();

	UFUNCTION(Server, Reliable)
	void ServerSwitchWeapon(int32 Index);

	UFUNCTION(Server, Reliable)
	void ServerSlide();

	UFUNCTION(Server, Reliable)
	void ServerMelee(FVector_NetQuantize Origin, FVector_NetQuantizeNormal Direction);

	UFUNCTION(Server, Reliable)
	void ServerThrowGrenade(FVector_NetQuantize Origin, FVector_NetQuantizeNormal Direction);

	UFUNCTION(Server, Reliable)
	void ServerSetInteract(bool bHeld);

	UFUNCTION(Server, Reliable)
	void ServerActivateKillstreak();

	UFUNCTION(Client, Reliable)
	void ClientSyncAmmo(int32 WeaponIndex, int32 InMag, int32 Reserve);

	UFUNCTION(NetMulticast, Unreliable)
	void MulticastMeleeFX(FVector_NetQuantize HitLocation, bool bHitPlayer);

private:
	// Input glue
	void OnMove(const FInputActionValue& Value);
	void OnLookMouse(const FInputActionValue& Value);
	void OnLookStick(const FInputActionValue& Value);
	void OnFirePressed() { if (CanUseInput()) SetTriggerHeld(true); }
	void OnFireReleased() { SetTriggerHeld(false); }
	void OnAimPressed() { if (CanUseInput()) SetAimHeld(true); }
	void OnAimReleased() { SetAimHeld(false); }
	void OnJumpPressed() { if (CanUseInput()) RequestJump(); }
	void OnCrouchPressed() { if (CanUseInput()) RequestCrouch(); }
	void OnSprintPressed() { if (CanUseInput()) RequestSprint(!bIsSprinting); }
	void OnReloadPressed() { if (CanUseInput()) RequestReload(); }
	void OnSwitchPressed() { if (CanUseInput()) RequestSwitchWeapon(-1); }
	void OnWeapon1Pressed() { if (CanUseInput()) RequestSwitchWeapon(0); }
	void OnWeapon2Pressed() { if (CanUseInput()) RequestSwitchWeapon(1); }
	void OnMeleePressed() { if (CanUseInput()) RequestMelee(); }
	void OnGrenadePressed() { if (CanUseInput()) RequestGrenade(); }
	void OnKillstreakPressed() { if (CanUseInput()) RequestKillstreak(); }
	void OnInteractPressed() { if (CanUseInput()) SetInteractHeld(true); }
	void OnInteractReleased() { SetInteractHeld(false); }
	bool CanUseInput() const;
	AZSPlayerController* GetZSController() const;

	// Gameplay
	void TickWeapon(float DeltaSeconds);
	void TickRecoil(float DeltaSeconds);
	void TickMovementState(float DeltaSeconds);
	void TickViewmodel(float DeltaSeconds);
	void TickBodyAnimation(float DeltaSeconds);
	void TickServer(float DeltaSeconds);
	bool CanFireNow() const;
	void FireShot();
	void ProcessShot(const FVector& Origin, const TArray<FVector>& Directions);
	void GetAimViewpoint(FVector& OutOrigin, FRotator& OutRotation) const;
	void ApplyRecoil();
	void BeginReload();
	void DoSwitchWeapon(int32 Index);
	void StartSlide();
	void EndSlide();
	void DoMelee(const FVector& Origin, const FVector& Direction);
	void Die(AController* Killer, const FString& WeaponName, bool bHeadshot);

	// Visuals
	void BuildBody();
	void RefreshAppearance();
	void AttachWeapons();
	void UpdateWeaponVisibility();

	// Local state
	FVector2D MoveInput = FVector2D::ZeroVector;
	bool bTriggerHeld = false;
	bool bSemiLatch = false;
	int32 BurstShotsLeft = 0;
	bool bAimHeld = false;
	bool bInteractHeld = false;
	float AdsAlpha = 0.f;
	float Bloom = 0.f;
	float NextShotTime = 0.f;
	float LastShotTime = -10.f;
	float SprintEndTime = -10.f;
	float EquipEndTime = 0.f;
	float EquipDuration = 0.5f;
	float ReloadEndTime = 0.f;
	float ReloadDuration = 1.f;
	float MeleeReadyTime = 0.f;
	float MeleeAnimEnd = 0.f;
	float GrenadeReadyTime = 0.f;
	float GrenadeAnimEnd = 0.f;
	float SlideEndTime = -10.f;
	float SpawnTime = 0.f;
	float LastDamageTime = -100.f;
	TWeakObjectPtr<AController> LastAttacker;
	TMap<TWeakObjectPtr<AController>, float> RecentDamagers;
	int32 ShotsInSpray = 0;
	FRotator PendingRecoil = FRotator::ZeroRotator;
	float RecoilAccumPitch = 0.f;
	float RecoverRemaining = 0.f;

	// Viewmodel animation
	float SprintBlend = 0.f;
	float CrouchBlend = 0.f;
	float BobTime = 0.f;
	float WalkPhase = 0.f;
	float KickBack = 0.f;
	FRotator Sway = FRotator::ZeroRotator;
	float LandDip = 0.f;
	float EyeHeight = 165.f;

	// Appearance
	int32 AppearanceTeam = -100;
	FLinearColor OutfitColor = FLinearColor::White;
	FLinearColor SkinColor = FLinearColor::White;
	FLinearColor GloveColor = FLinearColor::Black;

	float MaxHealth = 100.f;
};
