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
		}
		return 12;
	}

	bool IsTeamMode(EZSMode Mode)
	{
		return Mode != EZSMode::FFA;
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
}
