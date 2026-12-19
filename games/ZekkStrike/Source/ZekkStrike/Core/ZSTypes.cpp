#include "Core/ZSTypes.h"

int32 FZSWeaponBuild::NumAttachments() const
{
	int32 Count = 0;
	for (const FName& Id : Attachments)
	{
		if (!Id.IsNone())
		{
			++Count;
		}
	}
	return Count;
}

uint16 FZSLoadout::GetPerkMask() const
{
	uint16 Mask = 0;
	for (int32 Tier = 0; Tier < ZS_NUM_PERK_TIERS; ++Tier)
	{
		Mask |= static_cast<uint16>(1u << static_cast<uint32>(ZS::PerkAt(Tier, GetPerkChoice(Tier))));
	}
	return Mask;
}

namespace ZS
{
	FLinearColor TeamColor(int32 Team)
	{
		static const FLinearColor Colors[] = {
			FLinearColor(0.05f, 0.35f, 1.00f), // blue
			FLinearColor(1.00f, 0.35f, 0.03f), // orange
			FLinearColor(0.15f, 0.80f, 0.20f), // green
			FLinearColor(0.60f, 0.20f, 1.00f), // purple
			FLinearColor(1.00f, 0.80f, 0.05f), // yellow
			FLinearColor(1.00f, 0.25f, 0.60f), // pink
			FLinearColor(0.05f, 0.85f, 0.90f), // cyan
			FLinearColor(0.85f, 0.08f, 0.10f), // red
			FLinearColor(0.55f, 0.35f, 0.15f), // brown
			FLinearColor(0.90f, 0.90f, 0.95f), // white
			FLinearColor(0.30f, 0.30f, 0.35f), // slate
			FLinearColor(0.50f, 0.90f, 0.60f), // mint
		};
		if (Team < 0)
		{
			return FLinearColor(0.7f, 0.7f, 0.7f);
		}
		return Colors[Team % UE_ARRAY_COUNT(Colors)];
	}

	FString TeamName(int32 Team)
	{
		static const TCHAR* Names[] = {
			TEXT("Blue"), TEXT("Orange"), TEXT("Green"), TEXT("Purple"), TEXT("Yellow"), TEXT("Pink"),
			TEXT("Cyan"), TEXT("Red"), TEXT("Brown"), TEXT("White"), TEXT("Slate"), TEXT("Mint")
		};
		if (Team < 0)
		{
			return TEXT("None");
		}
		return Names[Team % UE_ARRAY_COUNT(Names)];
	}

	FString ModeName(EZSMode Mode)
	{
		switch (Mode)
		{
		case EZSMode::FFA:  return TEXT("Free For All");
		case EZSMode::TDM:  return TEXT("Team Deathmatch");
		case EZSMode::Duos: return TEXT("Duos");
		case EZSMode::CTF:  return TEXT("Capture the Flag");
		case EZSMode::SND:  return TEXT("Search & Destroy");
		case EZSMode::KillConfirmed: return TEXT("Kill Confirmed");
		case EZSMode::GunGame: return TEXT("Gun Game");
		}
		return TEXT("Unknown");
	}

	FString ModeAlias(EZSMode Mode)
	{
		switch (Mode)
		{
		case EZSMode::FFA:  return TEXT("ffa");
		case EZSMode::TDM:  return TEXT("tdm");
		case EZSMode::Duos: return TEXT("duos");
		case EZSMode::CTF:  return TEXT("ctf");
		case EZSMode::SND:  return TEXT("snd");
		case EZSMode::KillConfirmed: return TEXT("kc");
		case EZSMode::GunGame: return TEXT("gun");
		}
		return TEXT("tdm");
	}

	FString ModeBlurb(EZSMode Mode)
	{
		switch (Mode)
		{
		case EZSMode::FFA:  return TEXT("Everyone for themselves. First to 30 eliminations wins.");
		case EZSMode::TDM:  return TEXT("Two teams. First team to 75 eliminations wins.");
		case EZSMode::Duos: return TEXT("Squads of two. First duo to 30 eliminations wins.");
		case EZSMode::CTF:  return TEXT("Grab the enemy flag and bring it home. First to 3 captures.");
		case EZSMode::SND:  return TEXT("One life per round. Plant or defuse the bomb. First to 4 rounds.");
		case EZSMode::KillConfirmed: return TEXT("Kills only count when you grab the dog tag. Deny theirs. First to 50.");
		case EZSMode::GunGame: return TEXT("Every kill gives you the next gun. First through the whole ladder wins.");
		}
		return FString();
	}

	int32 DefaultLobbySize(EZSMode Mode)
	{
		switch (Mode)
		{
		case EZSMode::FFA:  return 10;
		case EZSMode::TDM:  return 12;
		case EZSMode::Duos: return 10;
		case EZSMode::CTF:  return 12;
		case EZSMode::SND:  return 10;
		case EZSMode::KillConfirmed: return 12;
		case EZSMode::GunGame: return 10;
		}
		return 12;
	}

	bool IsTeamMode(EZSMode Mode)
	{
		return Mode != EZSMode::FFA && Mode != EZSMode::GunGame;
	}

	FString MapSizeName(EZSMapSize Size)
	{
		switch (Size)
		{
		case EZSMapSize::Medium: return TEXT("Medium");
		case EZSMapSize::Large:  return TEXT("Large");
		case EZSMapSize::Huge:   return TEXT("Huge");
		}
		return TEXT("Large");
	}

	float MapSizeUU(EZSMapSize Size)
	{
		switch (Size)
		{
		case EZSMapSize::Medium: return 30000.f; // 300 m across
		case EZSMapSize::Large:  return 45000.f; // 450 m
		case EZSMapSize::Huge:   return 65000.f; // 650 m
		}
		return 45000.f;
	}

	FString DifficultyName(int32 Difficulty)
	{
		switch (Difficulty)
		{
		case 0: return TEXT("Recruit");
		case 1: return TEXT("Regular");
		case 2: return TEXT("Veteran");
		}
		return TEXT("Regular");
	}

	EZSPerk PerkAt(int32 Tier, int32 Choice)
	{
		const int32 Value = FMath::Clamp(Tier, 0, ZS_NUM_PERK_TIERS - 1) * ZS_PERKS_PER_TIER + FMath::Clamp(Choice, 0, ZS_PERKS_PER_TIER - 1);
		return static_cast<EZSPerk>(Value);
	}

	FString PerkName(EZSPerk Perk)
	{
		switch (Perk)
		{
		case EZSPerk::Lightweight: return TEXT("Lightweight");
		case EZSPerk::Scavenger:   return TEXT("Scavenger");
		case EZSPerk::FlakJacket:  return TEXT("Flak Jacket");
		case EZSPerk::Quickhands:  return TEXT("Quickhands");
		case EZSPerk::Hardline:    return TEXT("Hardline");
		case EZSPerk::Ghost:       return TEXT("Ghost");
		case EZSPerk::SteadyAim:   return TEXT("Steady Aim");
		case EZSPerk::Tactician:   return TEXT("Tactician");
		case EZSPerk::Recon:       return TEXT("Recon");
		}
		return FString();
	}

	FString PerkBlurb(EZSPerk Perk)
	{
		switch (Perk)
		{
		case EZSPerk::Lightweight: return TEXT("Move 7% faster.");
		case EZSPerk::Scavenger:   return TEXT("Kills refill a magazine for each gun and a grenade.");
		case EZSPerk::FlakJacket:  return TEXT("Take half damage from explosives.");
		case EZSPerk::Quickhands:  return TEXT("Reload and swap weapons 25% faster.");
		case EZSPerk::Hardline:    return TEXT("Killstreaks need one less kill.");
		case EZSPerk::Ghost:       return TEXT("Invisible to enemy UAVs and radar pings.");
		case EZSPerk::SteadyAim:   return TEXT("30% tighter hip-fire spread.");
		case EZSPerk::Tactician:   return TEXT("Spawn with an extra grenade.");
		case EZSPerk::Recon:       return TEXT("Enemies you hit show on your team's radar.");
		}
		return FString();
	}

	FString KillstreakName(EZSKillstreak Streak)
	{
		switch (Streak)
		{
		case EZSKillstreak::UAV:    return TEXT("UAV");
		case EZSKillstreak::Mortar: return TEXT("Mortar Strike");
		case EZSKillstreak::Drone:  return TEXT("Attack Drone");
		default: break;
		}
		return FString();
	}

	int32 KillstreakCost(EZSKillstreak Streak)
	{
		switch (Streak)
		{
		case EZSKillstreak::UAV:    return 3;
		case EZSKillstreak::Mortar: return 5;
		case EZSKillstreak::Drone:  return 7;
		default: break;
		}
		return 1000;
	}

	FName ExplosiveTag()
	{
		static const FName Tag(TEXT("ZSExplosive"));
		return Tag;
	}
}
