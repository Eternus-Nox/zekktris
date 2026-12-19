#pragma once

#include "CoreMinimal.h"
#include "ZSTypes.generated.h"

/** Hitscan bullets use this channel (named "Weapon" in DefaultEngine.ini). */
#define ZS_TRACE_WEAPON ECC_GameTraceChannel1

static constexpr int32 ZS_NUM_SLOTS = 6;
static constexpr int32 ZS_MAX_ATTACHMENTS = 5;
static constexpr int32 ZS_NO_TEAM = -1;
static constexpr int32 ZS_NUM_MODES = 7;
static constexpr int32 ZS_NUM_PERK_TIERS = 3;
static constexpr int32 ZS_PERKS_PER_TIER = 3;
static constexpr int32 ZS_NUM_CLASSES = 3;

UENUM(BlueprintType)
enum class EZSMode : uint8
{
	FFA,
	TDM,
	Duos,
	CTF,
	SND,
	KillConfirmed,
	GunGame
};

UENUM(BlueprintType)
enum class EZSMapSize : uint8
{
	Medium,
	Large,
	Huge
};

UENUM(BlueprintType)
enum class EZSWeaponClass : uint8
{
	AssaultRifle,
	SMG,
	LMG,
	Marksman,
	Sniper,
	Shotgun,
	Pistol,
	Launcher
};

UENUM(BlueprintType)
enum class EZSFireMode : uint8
{
	Auto,
	Semi,
	Burst
};

UENUM(BlueprintType)
enum class EZSSlot : uint8
{
	Muzzle,
	Barrel,
	Optic,
	Underbarrel,
	Magazine,
	Stock
};

UENUM()
enum class EZSShape : uint8
{
	Cube,
	Cylinder,
	Sphere,
	Cone
};

UENUM()
enum class EZSAnnounce : uint8
{
	Message,
	FlagTaken,
	FlagDropped,
	FlagReturned,
	FlagCaptured,
	BombPlanted,
	BombDefused,
	BombExploded,
	RoundStart,
	RoundWon,
	SidesSwitched,
	MatchStart,
	HostMigrated
};

/** Perks: one from each tier per class. Value = tier * ZS_PERKS_PER_TIER + choice. */
UENUM(BlueprintType)
enum class EZSPerk : uint8
{
	// Tier 1
	Lightweight,
	Scavenger,
	FlakJacket,
	// Tier 2
	Quickhands,
	Hardline,
	Ghost,
	// Tier 3
	SteadyAim,
	Tactician,
	Recon
};

/** Rewards for kills in a row without dying. */
UENUM(BlueprintType)
enum class EZSKillstreak : uint8
{
	None,
	UAV,
	Mortar,
	Drone
};

/** One gun as the player built it in the Gunsmith. */
USTRUCT(BlueprintType)
struct FZSWeaponBuild
{
	GENERATED_BODY()

	UPROPERTY(SaveGame)
	FName WeaponId;

	/** Indexed by EZSSlot. NAME_None means the slot is empty. */
	UPROPERTY(SaveGame)
	TArray<FName> Attachments;

	UPROPERTY(SaveGame)
	uint8 Camo = 0;

	FName GetAttachment(EZSSlot Slot) const
	{
		const int32 Index = static_cast<int32>(Slot);
		return Attachments.IsValidIndex(Index) ? Attachments[Index] : NAME_None;
	}

	void SetAttachment(EZSSlot Slot, FName Id)
	{
		if (Attachments.Num() < ZS_NUM_SLOTS)
		{
			Attachments.SetNum(ZS_NUM_SLOTS);
		}
		Attachments[static_cast<int32>(Slot)] = Id;
	}

	int32 NumAttachments() const;

	bool operator==(const FZSWeaponBuild& Other) const
	{
		return WeaponId == Other.WeaponId && Attachments == Other.Attachments && Camo == Other.Camo;
	}
	bool operator!=(const FZSWeaponBuild& Other) const { return !(*this == Other); }
};

/** A create-a-class slot: primary + secondary. */
USTRUCT(BlueprintType)
struct FZSLoadout
{
	GENERATED_BODY()

	UPROPERTY(SaveGame)
	FString Name;

	UPROPERTY(SaveGame)
	FZSWeaponBuild Primary;

	UPROPERTY(SaveGame)
	FZSWeaponBuild Secondary;

	/** Choice (0..2) in each perk tier. */
	UPROPERTY(SaveGame)
	uint8 Perk1 = 0;

	UPROPERTY(SaveGame)
	uint8 Perk2 = 0;

	UPROPERTY(SaveGame)
	uint8 Perk3 = 0;

	uint8 GetPerkChoice(int32 Tier) const { return Tier == 0 ? Perk1 : (Tier == 1 ? Perk2 : Perk3); }
	void SetPerkChoice(int32 Tier, uint8 Choice)
	{
		Choice = static_cast<uint8>(FMath::Clamp<int32>(Choice, 0, ZS_PERKS_PER_TIER - 1));
		(Tier == 0 ? Perk1 : (Tier == 1 ? Perk2 : Perk3)) = Choice;
	}
	/** Bit per EZSPerk. */
	uint16 GetPerkMask() const;
};

USTRUCT(BlueprintType)
struct FZSMatchSettings
{
	GENERATED_BODY()

	UPROPERTY(SaveGame)
	EZSMode Mode = EZSMode::TDM;

	UPROPERTY(SaveGame)
	EZSMapSize MapSize = EZSMapSize::Large;

	/** 0 = roll a new random map each match. */
	UPROPERTY(SaveGame)
	int32 Seed = 0;

	UPROPERTY(SaveGame)
	int32 LobbySize = 12;

	/** 0 easy, 1 normal, 2 hard. */
	UPROPERTY(SaveGame)
	int32 BotDifficulty = 1;

	UPROPERTY(SaveGame)
	bool bOnline = false;
};

USTRUCT(BlueprintType)
struct FZSUserSettings
{
	GENERATED_BODY()

	UPROPERTY(SaveGame)
	float MouseSensitivity = 1.0f;

	UPROPERTY(SaveGame)
	float AdsSensitivity = 0.85f;

	UPROPERTY(SaveGame)
	float StickSensitivity = 1.0f;

	UPROPERTY(SaveGame)
	float FieldOfView = 95.f;

	UPROPERTY(SaveGame)
	bool bInvertY = false;

	UPROPERTY(SaveGame)
	FString PlayerName = TEXT("Player");
};

USTRUCT()
struct FZSKillFeedEntry
{
	GENERATED_BODY()

	UPROPERTY()
	FString Killer;

	UPROPERTY()
	FString Victim;

	UPROPERTY()
	FString Weapon;

	UPROPERTY()
	int32 KillerTeam = ZS_NO_TEAM;

	UPROPERTY()
	int32 VictimTeam = ZS_NO_TEAM;

	UPROPERTY()
	int32 KillerId = -1;

	UPROPERTY()
	int32 VictimId = -1;

	UPROPERTY()
	bool bHeadshot = false;

	/** Local only: when this client received it. */
	float LocalTime = 0.f;
};

namespace ZS
{
	FLinearColor TeamColor(int32 Team);
	FString TeamName(int32 Team);
	FString ModeName(EZSMode Mode);
	FString ModeAlias(EZSMode Mode);
	FString ModeBlurb(EZSMode Mode);
	int32 DefaultLobbySize(EZSMode Mode);
	bool IsTeamMode(EZSMode Mode);
	FString MapSizeName(EZSMapSize Size);
	float MapSizeUU(EZSMapSize Size);
	FString DifficultyName(int32 Difficulty);

	EZSPerk PerkAt(int32 Tier, int32 Choice);
	FString PerkName(EZSPerk Perk);
	FString PerkBlurb(EZSPerk Perk);
	inline bool MaskHasPerk(uint16 Mask, EZSPerk Perk) { return (Mask & (1u << static_cast<uint32>(Perk))) != 0; }

	FString KillstreakName(EZSKillstreak Streak);
	/** Kills in a row needed (before Hardline). */
	int32 KillstreakCost(EZSKillstreak Streak);

	/** Actors with this tag deal explosive damage (Flak Jacket halves it). */
	FName ExplosiveTag();

	/** Smooth 0..1 step, handy for animation blends. */
	inline float Smooth(float X) { X = FMath::Clamp(X, 0.f, 1.f); return X * X * (3.f - 2.f * X); }
}
