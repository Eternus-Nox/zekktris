#pragma once

#include "CoreMinimal.h"
#include "Core/ZSTypes.h"

/** What a weapon part is painted with. Camo roles follow the selected camo. */
enum class EZSRole : uint8
{
	Camo,
	Accent,
	Metal,
	Polymer,
	Glass,
	Red,
	Wood
};

/** Base-model parts that an attachment in that slot replaces. */
enum class EZSPartTag : uint8
{
	None,
	Mag,
	Stock,
	Iron
};

/** One primitive of a weapon model. Sizes are in centimetres; weapon space is X forward, Z up. */
struct FZSPart
{
	EZSShape Shape = EZSShape::Cube;
	FVector Center = FVector::ZeroVector;
	FVector Size = FVector(1.f);
	FRotator Rot = FRotator::ZeroRotator;
	EZSRole Role = EZSRole::Camo;
	EZSPartTag Tag = EZSPartTag::None;
};

struct FZSWeaponStats
{
	// Damage
	float Damage = 30.f;
	float MinDamage = 20.f;
	float RangeStart = 2500.f;
	float RangeEnd = 5000.f;
	float HeadMult = 1.4f;
	int32 Pellets = 1;
	float PelletSpread = 0.f;
	float MaxRange = 30000.f;

	// Rate / ammo
	EZSFireMode FireMode = EZSFireMode::Auto;
	float RPM = 700.f;
	int32 BurstCount = 3;
	float BurstDelay = 0.25f;
	int32 MagSize = 30;
	int32 ReserveMags = 4;
	float ReloadTime = 2.2f;

	// Handling
	float AdsTime = 0.25f;
	float Zoom = 1.25f;
	float HipSpread = 4.f;
	float AdsSpread = 0.1f;
	float MoveSpread = 2.f;
	float SpreadPerShot = 0.35f;
	float MaxBloom = 3.f;
	float RecoilV = 0.6f;
	float RecoilH = 0.25f;
	float Recovery = 0.6f;
	float MoveSpeed = 1.f;
	float SprintToFire = 0.2f;
	float EquipTime = 0.45f;

	// Launchers: fire an explosive round instead of a hitscan bullet
	bool bProjectile = false;
	float ProjectileSpeed = 4500.f;
	float ProjectileGravity = 0.f;
	float BlastRadius = 450.f;

	// Derived from the build
	bool bSuppressed = false;
	bool bScope = false;
	float SightZ = 8.f;
	float EyeRelief = 22.f;
	FVector MuzzlePos = FVector::ZeroVector;
};

struct FZSStatMods
{
	float Damage = 1.f;
	float Range = 1.f;
	float FireRate = 1.f;
	float Mag = 1.f;
	float Reload = 1.f;
	float Ads = 1.f;
	float HipSpread = 1.f;
	float AdsSpread = 1.f;
	float RecoilV = 1.f;
	float RecoilH = 1.f;
	float Move = 1.f;
	float SprintToFire = 1.f;
	bool bSuppress = false;
};

struct FZSWeaponModel
{
	TArray<FZSPart> Parts;
	FVector Sockets[ZS_NUM_SLOTS];
	float IronSightZ = 8.f;
	FVector RightHand = FVector::ZeroVector;
	FVector LeftHand = FVector::ZeroVector;
	/** Where the gun sits in camera space when hip-firing. */
	FVector HipOffset = FVector(34.f, 13.f, -15.f);
};

struct FZSWeaponDef
{
	FName Id;
	FString Name;
	FString Blurb;
	EZSWeaponClass Class = EZSWeaponClass::AssaultRifle;
	bool bSecondary = false;
	FZSWeaponStats Stats;
	FZSWeaponModel Model;
	TArray<FName> DefaultAttachments;
};

struct FZSAttachmentDef
{
	FName Id;
	FString Name;
	EZSSlot Slot = EZSSlot::Muzzle;
	uint32 ClassMask = 0;
	FZSStatMods Mods;
	TArray<FZSPart> Parts;
	/** Optics: height of the sight line above the optic socket, magnification and eye relief. */
	float SightZ = 0.f;
	float Zoom = 0.f;
	float EyeRelief = 0.f;
	bool bScope = false;
	/** Muzzle/barrel: how far the muzzle moves forward. */
	float Extend = 0.f;
};

struct FZSCamo
{
	FString Name;
	FLinearColor Main;
	FLinearColor Accent;
};

/** Six 0..1 bars shown in the Gunsmith. */
struct FZSDisplayStats
{
	float Values[6] = { 0, 0, 0, 0, 0, 0 };
	static const TCHAR* Label(int32 Index);
};

namespace ZSWeaponDB
{
	const TArray<FZSWeaponDef>& Weapons();
	const FZSWeaponDef* FindWeapon(FName Id);
	const TArray<FZSAttachmentDef>& Attachments();
	const FZSAttachmentDef* FindAttachment(FName Id);
	bool IsCompatible(const FZSWeaponDef& Weapon, const FZSAttachmentDef& Attachment);
	TArray<const FZSAttachmentDef*> CompatibleAttachments(const FZSWeaponDef& Weapon, EZSSlot Slot);
	TArray<const FZSWeaponDef*> WeaponsFor(bool bSecondary);
	const TArray<FZSCamo>& Camos();
	const FZSCamo& Camo(int32 Index);

	/** Applies every attachment to the base stats. */
	FZSWeaponStats ResolveStats(const FZSWeaponBuild& Build);
	/** Drops unknown/incompatible attachments and enforces the 5-attachment cap. */
	FZSWeaponBuild Sanitize(const FZSWeaponBuild& Build, bool bSecondary);
	FZSDisplayStats DisplayStats(const FZSWeaponStats& Stats);

	FZSLoadout DefaultLoadout(int32 Index);

	/** Gun Game: the weapons in order, and the build handed out for a level. */
	const TArray<FName>& GunGameLadder();
	FZSWeaponBuild GunGameBuild(int32 Level);
	FZSLoadout RandomLoadout(FRandomStream& Rng);

	FString ClassName(EZSWeaponClass Class);
	FString SlotName(EZSSlot Slot);
	/** e.g. "+Recoil Control  -ADS Speed". */
	FString DescribeMods(const FZSAttachmentDef& Attachment);
}
