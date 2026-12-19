#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "Core/ZSTypes.h"
#include "Weapons/ZSWeaponData.h"
#include "ZSWeapon.generated.h"

class UStaticMeshComponent;
class UPointLightComponent;

/** Shared body layout between the character and the third-person weapon arms. */
namespace ZSBody
{
	/** Where the third-person weapon sits relative to the aim pivot (shoulder height). */
	inline const FVector TPAnchorOffset(24.f, 14.f, -16.f);
	inline const FVector ShoulderR(0.f, 22.f, 0.f);
	inline const FVector ShoulderL(0.f, -22.f, 0.f);
}

/**
 * A gun assembled at runtime from its build (base model + attachments + camo).
 * It owns two copies of its visuals: a first-person set only its owner sees (with arms)
 * and a third-person set everybody else sees. Firing logic lives on AZSCharacter;
 * this actor holds the stats, ammo and cosmetics.
 */
UCLASS(NotBlueprintable)
class AZSWeapon : public AActor
{
	GENERATED_BODY()

public:
	AZSWeapon();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void Tick(float DeltaSeconds) override;

	/** Server (or local preview): sets the build and fills ammo. */
	void SetBuild(const FZSWeaponBuild& InBuild);
	const FZSWeaponBuild& GetBuild() const { return Build; }
	const FZSWeaponDef& GetDef() const;
	const FZSWeaponStats& GetStats() const { return Stats; }
	FString GetDisplayName() const;

	/** Hooks the first/third person visuals onto the character's anchors. */
	void AttachToCharacter(USceneComponent* FirstPersonAnchor, USceneComponent* ThirdPersonAnchor,
		const FLinearColor& Sleeve, const FLinearColor& Glove, const FLinearColor& Skin);

	/** Menu turntable: a single visible set, no arms. */
	void SetPreviewMode();

	void SetShown(bool bInShown);
	void SetFirstPersonHidden(bool bHidden);

	FVector GetMuzzleLocation(bool bFirstPerson) const;
	void PlayMuzzleFlash(bool bFirstPerson);

	// Ammo -------------------------------------------------------------
	UPROPERTY(Replicated)
	int32 AmmoInMag = 0;

	UPROPERTY(Replicated)
	int32 AmmoReserve = 0;

	void RefillAmmo();
	void FinishReload();
	bool CanReload() const { return AmmoInMag < Stats.MagSize && AmmoReserve > 0; }

protected:
	UPROPERTY(ReplicatedUsing = OnRep_Build)
	FZSWeaponBuild Build;

	UFUNCTION()
	void OnRep_Build();

	void RebuildVisuals();
	void ClearVisuals();
	void ApplyVisibility();
	void BuildSet(USceneComponent* Parent, bool bFirstPerson, TArray<TObjectPtr<UStaticMeshComponent>>& OutParts);
	FLinearColor RoleColor(EZSRole Role) const;

	UPROPERTY()
	TObjectPtr<USceneComponent> Root;

	UPROPERTY()
	TObjectPtr<USceneComponent> FirstPersonRoot;

	UPROPERTY()
	TObjectPtr<USceneComponent> ThirdPersonRoot;

	UPROPERTY()
	TArray<TObjectPtr<UStaticMeshComponent>> FirstPersonParts;

	UPROPERTY()
	TArray<TObjectPtr<UStaticMeshComponent>> ThirdPersonParts;

	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> FirstPersonFlash;

	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> ThirdPersonFlash;

	UPROPERTY()
	TObjectPtr<UPointLightComponent> FlashLight;

	FZSWeaponStats Stats;
	FLinearColor SleeveColor = FLinearColor(0.1f, 0.3f, 0.9f);
	FLinearColor GloveColor = FLinearColor(0.08f, 0.08f, 0.09f);
	FLinearColor SkinColor = FLinearColor(0.9f, 0.68f, 0.52f);
	bool bAttached = false;
	bool bPreview = false;
	bool bShown = true;
	bool bFirstPersonHidden = false;
	float FlashTimeLeft = 0.f;
};
