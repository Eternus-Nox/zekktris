#include "UI/ZSHUD.h"
#include "Player/ZSPlayerController.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "Game/ZSGameState.h"
#include "Weapons/ZSWeapon.h"
#include "Weapons/ZSWeaponData.h"
#include "World/ZSMapGenerator.h"
#include "World/ZSObjectives.h"
#include "Core/ZSGameInstance.h"
#include "Engine/Canvas.h"
#include "Camera/PlayerCameraManager.h"
#include "Engine/Engine.h"
#include "Engine/Font.h"
#include "Engine/Texture2D.h"
#include "CanvasItem.h"
#include "EngineUtils.h"

namespace
{
	const FLinearColor White(1.f, 1.f, 1.f, 1.f);
	const FLinearColor Shadow(0.f, 0.f, 0.f, 0.6f);
	const FLinearColor Panel(0.02f, 0.03f, 0.06f, 0.55f);
	const FLinearColor Friendly(0.25f, 0.65f, 1.f, 1.f);
	const FLinearColor Hostile(1.f, 0.25f, 0.2f, 1.f);
	const FLinearColor Gold(1.f, 0.8f, 0.2f, 1.f);

	FString Clock(int32 Seconds)
	{
		Seconds = FMath::Max(0, Seconds);
		return FString::Printf(TEXT("%d:%02d"), Seconds / 60, Seconds % 60);
	}

	FLinearColor WithAlpha(FLinearColor C, float A)
	{
		C.A *= FMath::Clamp(A, 0.f, 1.f);
		return C;
	}
}

// ---------------------------------------------------------------------------- helpers

void AZSHUD::Text(const FString& InText, float X, float Y, const FLinearColor& Color, float Scale, bool bCenter, UFont* Font, bool bRight)
{
	if (!Canvas || InText.IsEmpty())
	{
		return;
	}
	UFont* UseFont = Font ? Font : GEngine->GetMediumFont();
	FCanvasTextItem Item(FVector2D(X, Y), FText::FromString(InText), UseFont, Color);
	Item.Scale = FVector2D(Scale * UIScale, Scale * UIScale);
	Item.bOutlined = true;
	Item.OutlineColor = FLinearColor(0.f, 0.f, 0.f, Color.A * 0.8f);
	if (bCenter || bRight)
	{
		const FVector2D Size = TextSize(InText, Scale, UseFont);
		Item.Position.X -= bCenter ? Size.X * 0.5f : Size.X;
	}
	Canvas->DrawItem(Item);
}

FVector2D AZSHUD::TextSize(const FString& InText, float Scale, UFont* Font) const
{
	const UFont* UseFont = Font ? Font : GEngine->GetMediumFont();
	if (!UseFont || InText.IsEmpty())
	{
		return FVector2D::ZeroVector;
	}
	return FVector2D(UseFont->GetStringSize(*InText), UseFont->GetStringHeightSize(*InText)) * Scale * UIScale;
}

void AZSHUD::Rect(float X, float Y, float W, float H, const FLinearColor& Color)
{
	if (!Canvas)
	{
		return;
	}
	FCanvasTileItem Tile(FVector2D(X, Y), FVector2D(W, H), Color);
	Tile.BlendMode = SE_BLEND_Translucent;
	Canvas->DrawItem(Tile);
}

void AZSHUD::Line(float X0, float Y0, float X1, float Y1, const FLinearColor& Color, float Thickness)
{
	if (!Canvas)
	{
		return;
	}
	FCanvasLineItem Item(FVector2D(X0, Y0), FVector2D(X1, Y1));
	Item.SetColor(Color);
	Item.LineThickness = Thickness * UIScale;
	Canvas->DrawItem(Item);
}

void AZSHUD::Bar(float X, float Y, float W, float H, float Fraction, const FLinearColor& Fill, const FLinearColor& Back)
{
	Rect(X, Y, W, H, Back);
	Rect(X, Y, W * FMath::Clamp(Fraction, 0.f, 1.f), H, Fill);
}

bool AZSHUD::WorldToScreen(const FVector& World, FVector2D& OutScreen) const
{
	if (!Canvas || !PC || !PC->PlayerCameraManager)
	{
		return false;
	}
	const FVector CamLoc = PC->PlayerCameraManager->GetCameraLocation();
	const FVector CamDir = PC->PlayerCameraManager->GetCameraRotation().Vector();
	if (FVector::DotProduct(World - CamLoc, CamDir) <= 0.f)
	{
		return false;
	}
	const FVector Projected = Canvas->Project(World);
	OutScreen = FVector2D(Projected.X, Projected.Y);
	return true;
}

void AZSHUD::Marker(const FVector& World, const FString& Label, const FLinearColor& Color, bool bClampToEdge)
{
	FVector2D Screen;
	const bool bInFront = WorldToScreen(World, Screen);
	const float Margin = 40.f * S();
	if (!bInFront)
	{
		if (!bClampToEdge || !PC || !PC->PlayerCameraManager)
		{
			return;
		}
		// Behind us: pin to the bottom edge on the correct side.
		const FVector Local = PC->PlayerCameraManager->GetCameraRotation().UnrotateVector(World - PC->PlayerCameraManager->GetCameraLocation());
		Screen = FVector2D(Local.Y > 0.f ? Canvas->ClipX - Margin : Margin, Canvas->ClipY - Margin * 3.f);
	}
	if (bClampToEdge)
	{
		Screen.X = FMath::Clamp(Screen.X, Margin, Canvas->ClipX - Margin);
		Screen.Y = FMath::Clamp(Screen.Y, Margin * 2.f, Canvas->ClipY - Margin * 3.f);
	}
	const float Size = 9.f * S();
	Line(Screen.X - Size, Screen.Y - Size * 1.6f, Screen.X, Screen.Y, Color, 3.f);
	Line(Screen.X + Size, Screen.Y - Size * 1.6f, Screen.X, Screen.Y, Color, 3.f);
	Text(Label, Screen.X, Screen.Y - Size * 4.2f, Color, 0.8f, true);
	if (PC && PC->PlayerCameraManager)
	{
		const int32 Meters = FMath::RoundToInt(FVector::Dist(World, PC->PlayerCameraManager->GetCameraLocation()) / 100.f);
		Text(FString::Printf(TEXT("%dm"), Meters), Screen.X, Screen.Y + Size * 0.4f, WithAlpha(White, 0.8f), 0.65f, true);
	}
}

int32 AZSHUD::MyTeam() const
{
	const AZSPlayerState* PS = PC ? PC->GetPlayerState<AZSPlayerState>() : nullptr;
	return PS ? PS->Team : ZS_NO_TEAM;
}

FLinearColor AZSHUD::RelColor(int32 Team) const
{
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	if (GS && GS->IsTeamMode() && GS->Mode != EZSMode::Duos)
	{
		return Team == MyTeam() ? Friendly : Hostile;
	}
	return ZS::TeamColor(Team);
}

// ---------------------------------------------------------------------------- main

void AZSHUD::DrawHUD()
{
	Super::DrawHUD();
	PC = Cast<AZSPlayerController>(GetOwningPlayerController());
	if (!Canvas || !PC)
	{
		return;
	}
	UIScale = Canvas->ClipY / 1080.f;
	Now = GetWorld()->GetTimeSeconds();
	AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	AZSCharacter* Character = Cast<AZSCharacter>(PC->GetPawn());
	if (Character && !Character->IsAlive())
	{
		Character = nullptr;
	}

	if (GS && GS->IsMatchOver())
	{
		DrawMatchOver(GS);
		return;
	}

	if (Character)
	{
		DrawObjectives(Character, GS);
		DrawNameTags(Character, GS);
		DrawScope(Character);
		DrawCrosshair(Character);
		DrawHitMarker();
		DrawDamage(Character);
		DrawVitals(Character);
		DrawInteract(Character, GS);
	}
	else
	{
		DrawDeathScreen(GS);
	}
	if (GS)
	{
		DrawRadar(Character, GS);
		DrawScoreBar(GS);
		DrawKillFeed(GS);
		DrawAnnouncements(GS);
	}
	DrawPopups();
	if (GS && GS->bHostMigrating)
	{
		DrawHostMigration(GS);
	}
	if (GS && PC->bScoreboardHeld)
	{
		DrawScoreboard(GS, false);
	}
	if (PC->IsMenuOpen())
	{
		DrawPauseMenu();
	}
}

void AZSHUD::DrawHostMigration(AZSGameState* GS)
{
	const float S = UIScale;
	const float CX = Canvas->ClipX * 0.5f;
	const float Y = Canvas->ClipY * 0.28f;
	Rect(CX - 380.f * S, Y - 20.f * S, 760.f * S, 130.f * S, FLinearColor(0.f, 0.f, 0.f, 0.55f));
	Text(GS->bPartyStart ? TEXT("WAITING FOR YOUR PARTY") : TEXT("HOST MIGRATION"), CX, Y, FLinearColor(1.f, 0.75f, 0.2f), 1.4f, true);
	FString Line;
	if (GS->MigrationResumeTime > 0.f)
	{
		const int32 Secs = FMath::Max(1, FMath::CeilToInt(GS->MigrationResumeTime - GS->GetServerWorldTimeSeconds()));
		Line = FString::Printf(TEXT("Resuming in %d"), Secs);
	}
	else
	{
		Line = FString::Printf(GS->bPartyStart ? TEXT("Waiting for the party to load in  (%d / %d)") : TEXT("Waiting for players to reconnect  (%d / %d)"),
			GS->MigrationArrived, GS->MigrationExpected);
	}
	Text(Line, CX, Y + 46.f * S, FLinearColor::White, 1.f, true);
	Text(FString::Printf(GS->bPartyStart ? TEXT("%s has the best connection and is hosting") : TEXT("%s is now hosting"), *GS->HostName),
		CX, Y + 80.f * S, FLinearColor(1.f, 1.f, 1.f, 0.7f), 0.75f, true);
}

// ---------------------------------------------------------------------------- crosshair & feedback

void AZSHUD::DrawCrosshair(AZSCharacter* Character)
{
	const AZSWeapon* Weapon = Character->GetCurrentWeapon();
	const float Ads = Character->GetAdsAlpha();
	if (Ads > 0.6f || Character->IsSprinting() || !PC->PlayerCameraManager)
	{
		return;
	}
	const float CX = Canvas->ClipX * 0.5f;
	const float CY = Canvas->ClipY * 0.5f;
	const float Fov = PC->PlayerCameraManager->GetFOVAngle();
	const float SpreadPx = FMath::Tan(FMath::DegreesToRadians(Character->GetSpreadDegrees() * 0.5f)) / FMath::Tan(FMath::DegreesToRadians(Fov * 0.5f)) * CX;
	const float Gap = FMath::Max(SpreadPx, 4.f * S());
	const float Len = 11.f * S();
	const FLinearColor Color = WithAlpha(White, 0.9f * (1.f - Ads / 0.6f));
	if (Weapon && Weapon->GetDef().Class == EZSWeaponClass::Shotgun)
	{
		// Circle for shotguns
		const int32 Segments = 24;
		for (int32 Index = 0; Index < Segments; ++Index)
		{
			const float A0 = 2.f * PI * Index / Segments, A1 = 2.f * PI * (Index + 1) / Segments;
			Line(CX + FMath::Cos(A0) * Gap, CY + FMath::Sin(A0) * Gap, CX + FMath::Cos(A1) * Gap, CY + FMath::Sin(A1) * Gap, Color, 1.5f);
		}
		Rect(CX - 1.5f * S(), CY - 1.5f * S(), 3.f * S(), 3.f * S(), Color);
		return;
	}
	Line(CX - Gap - Len, CY, CX - Gap, CY, Color, 2.f);
	Line(CX + Gap, CY, CX + Gap + Len, CY, Color, 2.f);
	Line(CX, CY - Gap - Len, CX, CY - Gap, Color, 2.f);
	Line(CX, CY + Gap, CX, CY + Gap + Len, Color, 2.f);
	Rect(CX - 1.f * S(), CY - 1.f * S(), 2.f * S(), 2.f * S(), Color);
}

void AZSHUD::DrawScope(AZSCharacter* Character)
{
	if (!Character->IsScoped() || Character->GetAdsAlpha() < 0.92f)
	{
		return;
	}
	const float CX = Canvas->ClipX * 0.5f;
	const float CY = Canvas->ClipY * 0.5f;
	const float R = Canvas->ClipY * 0.46f;
	const FLinearColor Black(0.f, 0.f, 0.f, 1.f);
	// Black frame around a round lens, built from horizontal strips.
	Rect(0.f, 0.f, CX - R, Canvas->ClipY, Black);
	Rect(CX + R, 0.f, Canvas->ClipX - CX - R, Canvas->ClipY, Black);
	const int32 Strips = 90;
	for (int32 Index = 0; Index < Strips; ++Index)
	{
		const float Y0 = CY - R + 2.f * R * Index / Strips;
		const float Y1 = CY - R + 2.f * R * (Index + 1) / Strips;
		const float Ym = (Y0 + Y1) * 0.5f - CY;
		const float Half = FMath::Sqrt(FMath::Max(0.f, R * R - Ym * Ym));
		Rect(CX - R, Y0, R - Half, Y1 - Y0 + 1.f, Black);
		Rect(CX + Half, Y0, R - Half, Y1 - Y0 + 1.f, Black);
	}
	Rect(0.f, 0.f, Canvas->ClipX, CY - R, Black);
	Rect(0.f, CY + R, Canvas->ClipX, Canvas->ClipY - CY - R, Black);
	// Reticle
	const FLinearColor Ret(0.f, 0.f, 0.f, 0.9f);
	Line(CX - R, CY, CX - 30.f * S(), CY, Ret, 2.f);
	Line(CX + 30.f * S(), CY, CX + R, CY, Ret, 2.f);
	Line(CX, CY + 30.f * S(), CX, CY + R, Ret, 2.f);
	Line(CX, CY - R, CX, CY - 30.f * S(), Ret, 1.f);
	Rect(CX - 2.f * S(), CY - 2.f * S(), 4.f * S(), 4.f * S(), FLinearColor(1.f, 0.1f, 0.1f, 0.9f));
}

void AZSHUD::DrawHitMarker()
{
	const float Age = Now - PC->HitMarkerTime;
	if (Age > 0.3f)
	{
		return;
	}
	const float CX = Canvas->ClipX * 0.5f;
	const float CY = Canvas->ClipY * 0.5f;
	const FLinearColor Color = WithAlpha(PC->bHitMarkerKill ? Hostile : (PC->bHitMarkerHead ? Gold : White), 1.f - Age / 0.3f);
	const float In = 7.f * S();
	const float Out = (PC->bHitMarkerKill ? 18.f : 14.f) * S();
	for (int32 SX = -1; SX <= 1; SX += 2)
	{
		for (int32 SY = -1; SY <= 1; SY += 2)
		{
			Line(CX + SX * In, CY + SY * In, CX + SX * Out, CY + SY * Out, Color, PC->bHitMarkerKill ? 3.f : 2.f);
		}
	}
}

void AZSHUD::DrawDamage(AZSCharacter* Character)
{
	const float CX = Canvas->ClipX * 0.5f;
	const float CY = Canvas->ClipY * 0.5f;
	const FRotator View = PC->GetControlRotation();
	for (const FZSDamageIndicator& Indicator : PC->DamageIndicators)
	{
		const float Age = Now - Indicator.Time;
		if (Age > 1.6f)
		{
			continue;
		}
		const FVector To = Indicator.From - Character->GetActorLocation();
		const float Angle = FMath::DegreesToRadians(To.Rotation().Yaw - View.Yaw);
		const float R = 150.f * S();
		// Screen up = forward.
		const FVector2D Dir(FMath::Sin(Angle), -FMath::Cos(Angle));
		const FVector2D Perp(-Dir.Y, Dir.X);
		const FVector2D Tip = FVector2D(CX, CY) + Dir * (R + 26.f * S());
		const FVector2D A = FVector2D(CX, CY) + Dir * R + Perp * 22.f * S();
		const FVector2D B = FVector2D(CX, CY) + Dir * R - Perp * 22.f * S();
		const FLinearColor Color = WithAlpha(FLinearColor(1.f, 0.1f, 0.05f, 0.85f), 1.f - Age / 1.6f);
		Line(A.X, A.Y, Tip.X, Tip.Y, Color, 4.f);
		Line(B.X, B.Y, Tip.X, Tip.Y, Color, 4.f);
		Line(A.X, A.Y, B.X, B.Y, Color, 3.f);
	}
	// Red edges when hurt.
	const float Hurt = 1.f - Character->GetHealth() / FMath::Max(1.f, Character->GetMaxHealth());
	if (Hurt > 0.3f)
	{
		const float A = (Hurt - 0.3f) * 0.6f;
		const float Edge = 120.f * S();
		const FLinearColor Red(0.8f, 0.f, 0.f, A);
		Rect(0.f, 0.f, Canvas->ClipX, Edge, Red);
		Rect(0.f, Canvas->ClipY - Edge, Canvas->ClipX, Edge, Red);
		Rect(0.f, Edge, Edge, Canvas->ClipY - 2.f * Edge, Red);
		Rect(Canvas->ClipX - Edge, Edge, Edge, Canvas->ClipY - 2.f * Edge, Red);
	}
}

void AZSHUD::DrawVitals(AZSCharacter* Character)
{
	const float Pad = 40.f * S();
	const float Bottom = Canvas->ClipY - Pad;

	// Health (bottom left)
	const float HW = 320.f * S(), HH = 16.f * S();
	const float Health = Character->GetHealth() / FMath::Max(1.f, Character->GetMaxHealth());
	const FLinearColor HealthColor = Health > 0.5f ? FLinearColor(0.3f, 0.95f, 0.4f) : (Health > 0.25f ? Gold : Hostile);
	Rect(Pad - 6.f * S(), Bottom - HH - 46.f * S(), HW + 12.f * S(), HH + 52.f * S(), Panel);
	Text(FString::Printf(TEXT("%d"), FMath::CeilToInt(Character->GetHealth())), Pad, Bottom - HH - 42.f * S(), White, 1.1f);
	Text(TEXT("HEALTH"), Pad + 70.f * S(), Bottom - HH - 34.f * S(), WithAlpha(White, 0.7f), 0.7f);
	Bar(Pad, Bottom - HH, HW, HH, Health, HealthColor, FLinearColor(0.f, 0.f, 0.f, 0.5f));

	// Weapon & ammo (bottom right)
	const AZSWeapon* Weapon = Character->GetCurrentWeapon();
	const float Right = Canvas->ClipX - Pad;
	Rect(Right - 340.f * S(), Bottom - 110.f * S(), 346.f * S(), 116.f * S(), Panel);
	if (Weapon)
	{
		const FZSWeaponStats& Stats = Weapon->GetStats();
		const bool bLow = Weapon->AmmoInMag <= Stats.MagSize / 4;
		Text(FString::Printf(TEXT("%d"), Weapon->AmmoInMag), Right - 120.f * S(), Bottom - 92.f * S(), bLow ? Hostile : White, 2.2f, false, GEngine->GetLargeFont(), true);
		Text(FString::Printf(TEXT("/ %d"), Weapon->AmmoReserve), Right - 110.f * S(), Bottom - 62.f * S(), WithAlpha(White, 0.75f), 1.f);
		Text(Weapon->GetDisplayName().ToUpper(), Right, Bottom - 24.f * S(), White, 0.85f, false, nullptr, true);
		const FString Mode = Stats.FireMode == EZSFireMode::Auto ? TEXT("AUTO") : (Stats.FireMode == EZSFireMode::Burst ? TEXT("BURST") : TEXT("SEMI"));
		Text(Mode, Right - 330.f * S(), Bottom - 24.f * S(), WithAlpha(White, 0.6f), 0.7f);
		if (Weapon->AmmoInMag == 0 && Weapon->AmmoReserve > 0 && !Character->IsReloading())
		{
			Text(TEXT("RELOAD"), Canvas->ClipX * 0.5f, Canvas->ClipY * 0.5f + 60.f * S(), Hostile, 1.f, true);
		}
		else if (Weapon->AmmoInMag == 0 && Weapon->AmmoReserve == 0)
		{
			Text(TEXT("NO AMMO"), Canvas->ClipX * 0.5f, Canvas->ClipY * 0.5f + 60.f * S(), Hostile, 1.f, true);
		}
	}
	// Grenades
	for (int32 Index = 0; Index < Character->GetGrenades(); ++Index)
	{
		const float X = Right - 330.f * S() + Index * 26.f * S();
		Rect(X, Bottom - 96.f * S(), 18.f * S(), 22.f * S(), FLinearColor(0.35f, 0.55f, 0.25f, 0.95f));
		Rect(X + 5.f * S(), Bottom - 102.f * S(), 8.f * S(), 6.f * S(), FLinearColor(0.7f, 0.7f, 0.7f, 0.95f));
	}
	// Killstreak ready
	if (const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>())
	{
		if (Mine->Killstreaks.Num() > 0)
		{
			const FString Ready = FString::Printf(TEXT("[4]  %s"), *ZS::KillstreakName(Mine->Killstreaks.Last()).ToUpper());
			const float Pulse = 0.65f + 0.35f * FMath::Sin(Now * 5.f);
			Text(Ready, Right, Bottom - 140.f * S(), WithAlpha(Gold, Pulse), 0.9f, false, nullptr, true);
		}
	}
	// Reload progress under the crosshair
	if (Character->IsReloading())
	{
		const float W = 160.f * S();
		Bar(Canvas->ClipX * 0.5f - W * 0.5f, Canvas->ClipY * 0.5f + 50.f * S(), W, 6.f * S(), Character->GetReloadProgress(), White, FLinearColor(0.f, 0.f, 0.f, 0.5f));
		Text(TEXT("RELOADING"), Canvas->ClipX * 0.5f, Canvas->ClipY * 0.5f + 60.f * S(), WithAlpha(White, 0.85f), 0.75f, true);
	}
}

// ---------------------------------------------------------------------------- radar

void AZSHUD::DrawRadar(AZSCharacter* Character, AZSGameState* GS)
{
	AZSMapGenerator* Map = AZSMapGenerator::Find(this);
	if (!Map || !Map->IsGenerated())
	{
		return;
	}
	const float Size = 250.f * S();
	const float X0 = 30.f * S();
	const float Y0 = 30.f * S();
	const float Range = 6000.f;
	const float Half = Map->GetHalfExtent();
	const FVector Center = Character ? Character->GetActorLocation() : (PC->PlayerCameraManager ? PC->PlayerCameraManager->GetCameraLocation() : FVector::ZeroVector);

	Rect(X0 - 4.f * S(), Y0 - 4.f * S(), Size + 8.f * S(), Size + 8.f * S(), FLinearColor(0.f, 0.f, 0.f, 0.6f));
	if (UTexture2D* Tex = Map->GetMinimapTexture())
	{
		// North (+X) is up, east (+Y) is right.
		const float U0 = (Center.Y - Range + Half) / (2.f * Half);
		const float V0 = (Half - Center.X - Range) / (2.f * Half);
		const float UV = 2.f * Range / (2.f * Half);
		FCanvasTileItem Tile(FVector2D(X0, Y0), Tex->GetResource(), FVector2D(Size, Size), FVector2D(U0, V0), FVector2D(U0 + UV, V0 + UV), FLinearColor(1.f, 1.f, 1.f, 0.92f));
		Tile.BlendMode = SE_BLEND_Translucent;
		Canvas->DrawItem(Tile);
	}
	auto ToRadar = [&](const FVector& P, FVector2D& Out)
	{
		const float DX = (P.Y - Center.Y) / Range;
		const float DY = (Center.X - P.X) / Range;
		Out = FVector2D(X0 + Size * 0.5f + DX * Size * 0.5f, Y0 + Size * 0.5f + DY * Size * 0.5f);
		return FMath::Abs(DX) <= 1.f && FMath::Abs(DY) <= 1.f;
	};
	auto Dot = [&](const FVector& P, const FLinearColor& Color, float Radius)
	{
		FVector2D R;
		if (ToRadar(P, R))
		{
			Rect(R.X - Radius * S(), R.Y - Radius * S(), 2.f * Radius * S(), 2.f * Radius * S(), Color);
		}
	};

	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();
	const bool bUAV = GS->HasUAV(Mine);
	const float ServerNow = GS->GetServerWorldTimeSeconds();
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		AZSCharacter* Other = *It;
		if (Other == Character || !Other->IsAlive())
		{
			continue;
		}
		const bool bEnemy = !Mine || GS->AreEnemies(Mine, Other->GetPlayerState());
		const AZSPlayerState* OtherPS = Other->GetZSPlayerState();
		const bool bGhost = OtherPS && OtherPS->HasPerk(EZSPerk::Ghost);
		if (!bEnemy)
		{
			Dot(Other->GetActorLocation(), RelColor(Other->GetTeam()), 4.f);
		}
		else if (!bGhost && (bUAV || ServerNow - Other->GetLastLoudShotTime() < 2.f))
		{
			// A UAV, or unsuppressed fire, shows enemies on the radar, CoD style.
			Dot(Other->GetActorLocation(), Hostile, 4.5f);
		}
		else if (ServerNow < Other->GetSpottedUntil())
		{
			// Recon: hit by someone on my team.
			Dot(Other->GetActorLocation(), Gold, 4.5f);
		}
	}
	for (TActorIterator<AZSDogTag> It(GetWorld()); It; ++It)
	{
		if (!It->IsCollected())
		{
			Dot(It->GetActorLocation(), RelColor(It->GetVictimTeam()), 3.f);
		}
	}
	for (TActorIterator<AZSFlag> It(GetWorld()); It; ++It)
	{
		Dot(It->GetFlagLocation(), RelColor(It->GetTeam()), 6.f);
	}
	for (TActorIterator<AZSBombSite> It(GetWorld()); It; ++It)
	{
		FVector2D R;
		if (ToRadar(It->GetActorLocation(), R))
		{
			Text(It->GetSiteName(), R.X, R.Y - 10.f * S(), Gold, 0.8f, true);
		}
	}
	for (TActorIterator<AZSBomb> It(GetWorld()); It; ++It)
	{
		if (It->GetState() != EZSBombState::Exploded && (It->GetState() == EZSBombState::Planted || MyTeam() == GS->AttackingTeam))
		{
			Dot(It->GetBombLocation(), FLinearColor(1.f, 0.55f, 0.1f), 5.f);
		}
	}
	// Me: an arrow in the middle
	const float Yaw = FMath::DegreesToRadians(PC->GetControlRotation().Yaw);
	const FVector2D C(X0 + Size * 0.5f, Y0 + Size * 0.5f);
	const FVector2D Fwd(FMath::Sin(Yaw), -FMath::Cos(Yaw));
	const FVector2D Side(-Fwd.Y, Fwd.X);
	const FVector2D Tip = C + Fwd * 10.f * S();
	const FVector2D L = C - Fwd * 6.f * S() + Side * 6.f * S();
	const FVector2D R = C - Fwd * 6.f * S() - Side * 6.f * S();
	Line(Tip.X, Tip.Y, L.X, L.Y, Gold, 2.5f);
	Line(Tip.X, Tip.Y, R.X, R.Y, Gold, 2.5f);
	Line(L.X, L.Y, R.X, R.Y, Gold, 2.5f);
	Text(Map->GetMapName(), X0, Y0 + Size + 8.f * S(), WithAlpha(White, 0.85f), 0.7f);
	if (bUAV)
	{
		Text(TEXT("UAV ONLINE"), X0 + Size, Y0 + Size + 8.f * S(), Friendly, 0.7f, false, nullptr, true);
	}
}

// ---------------------------------------------------------------------------- score bar, feed, announcements

void AZSHUD::DrawScoreBar(AZSGameState* GS)
{
	const float CX = Canvas->ClipX * 0.5f;
	const float Y = 24.f * S();
	const int32 Team = MyTeam();
	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();

	FString Timer;
	if (GS->Mode == EZSMode::SND)
	{
		Timer = Clock(FMath::CeilToInt(GS->GetPhaseSecondsLeft()));
	}
	else
	{
		Timer = Clock(GS->TimeRemaining);
	}
	Rect(CX - 200.f * S(), Y - 6.f * S(), 400.f * S(), 74.f * S(), Panel);
	Text(ZS::ModeName(GS->Mode).ToUpper(), CX, Y, WithAlpha(White, 0.75f), 0.7f, true);
	Text(Timer, CX, Y + 18.f * S(), GS->RoundPhase == EZSRoundPhase::Planted ? Hostile : White, 1.2f, true);

	if (GS->IsTeamMode() && GS->Mode != EZSMode::Duos)
	{
		const int32 Enemy = Team == 0 ? 1 : 0;
		const int32 Me = Team >= 0 ? Team : 0;
		Text(FString::Printf(TEXT("%d"), GS->GetTeamScore(Me)), CX - 110.f * S(), Y + 10.f * S(), Friendly, 1.6f, true, GEngine->GetLargeFont());
		Text(FString::Printf(TEXT("%d"), GS->GetTeamScore(Enemy)), CX + 110.f * S(), Y + 10.f * S(), Hostile, 1.6f, true, GEngine->GetLargeFont());
		if (GS->Mode == EZSMode::SND)
		{
			const bool bAttacking = Team == GS->AttackingTeam;
			Text(FString::Printf(TEXT("ROUND %d  -  %s"), GS->Round, bAttacking ? TEXT("ATTACK") : TEXT("DEFEND")), CX, Y + 76.f * S(), Gold, 0.8f, true);
			if (GS->RoundPhase == EZSRoundPhase::Prep)
			{
				Text(FString::Printf(TEXT("Round starts in %d"), FMath::CeilToInt(GS->GetPhaseSecondsLeft())), CX, Canvas->ClipY * 0.3f, White, 1.6f, true, GEngine->GetLargeFont());
			}
		}
		else
		{
			Text(FString::Printf(TEXT("FIRST TO %d"), GS->ScoreLimit), CX, Y + 76.f * S(), WithAlpha(White, 0.6f), 0.65f, true);
		}
	}
	else
	{
		// FFA / Duos: me vs the leader.
		int32 MyScore = 0, LeaderScore = 0;
		if (GS->Mode == EZSMode::Duos)
		{
			MyScore = GS->GetTeamScore(Team);
			for (int32 Score : GS->TeamScores)
			{
				LeaderScore = FMath::Max(LeaderScore, Score);
			}
		}
		else
		{
			const bool bGunGame = GS->Mode == EZSMode::GunGame;
			MyScore = Mine ? (bGunGame ? Mine->GunLevel : Mine->Kills) : 0;
			for (APlayerState* PS : GS->PlayerArray)
			{
				if (const AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS))
				{
					LeaderScore = FMath::Max(LeaderScore, bGunGame ? ZPS->GunLevel : ZPS->Kills);
				}
			}
		}
		Text(FString::Printf(TEXT("%d"), MyScore), CX - 110.f * S(), Y + 10.f * S(), Team >= 0 ? ZS::TeamColor(Team) : Friendly, 1.6f, true, GEngine->GetLargeFont());
		Text(FString::Printf(TEXT("%d"), LeaderScore), CX + 110.f * S(), Y + 10.f * S(), Gold, 1.6f, true, GEngine->GetLargeFont());
		Text(FString::Printf(TEXT("YOU  -  FIRST TO %d  -  LEADER"), GS->ScoreLimit), CX, Y + 76.f * S(), WithAlpha(White, 0.6f), 0.65f, true);
		if (GS->Mode == EZSMode::GunGame && Mine)
		{
			const TArray<FName>& Ladder = ZSWeaponDB::GunGameLadder();
			const int32 Next = Mine->GunLevel + 1;
			const FZSWeaponDef* NextDef = Ladder.IsValidIndex(Next) ? ZSWeaponDB::FindWeapon(Ladder[Next]) : nullptr;
			const FString Line = NextDef
				? FString::Printf(TEXT("GUN %d / %d   -   NEXT: %s"), Mine->GunLevel + 1, Ladder.Num(), *NextDef->Name.ToUpper())
				: FString::Printf(TEXT("GUN %d / %d   -   FINAL GUN"), FMath::Min(Mine->GunLevel + 1, Ladder.Num()), Ladder.Num());
			Text(Line, CX, Y + 98.f * S(), Gold, 0.7f, true);
		}
	}
	// Host + ping (the host is whoever had the best ping when the lobby formed).
	if (!GS->HostName.IsEmpty() && Mine)
	{
		const FString Info = PC->GetLocalRole() == ROLE_Authority
			? FString(TEXT("You are hosting"))
			: FString::Printf(TEXT("Host: %s   Ping: %d ms"), *GS->HostName, FMath::RoundToInt(Mine->GetPingInMilliseconds()));
		Text(Info, Canvas->ClipX - 20.f * S(), Canvas->ClipY - 20.f * S() - 12.f * S(), WithAlpha(White, 0.45f), 0.55f, false, nullptr, true);
	}
}

void AZSHUD::DrawKillFeed(AZSGameState* GS)
{
	const float Right = Canvas->ClipX - 30.f * S();
	float Y = 30.f * S();
	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();
	const int32 MyId = Mine ? Mine->GetPlayerId() : -2;
	for (const FZSKillFeedEntry& Entry : GS->KillFeed)
	{
		const float Age = Now - Entry.LocalTime;
		if (Age > 7.f)
		{
			continue;
		}
		const float A = FMath::Clamp(7.f - Age, 0.f, 1.f);
		const FString Weapon = FString::Printf(TEXT("  [%s%s]  "), *Entry.Weapon, Entry.bHeadshot ? TEXT(" HS") : TEXT(""));
		const FVector2D VictimSize = TextSize(Entry.Victim, 0.8f);
		const FVector2D WeaponSize = TextSize(Weapon, 0.7f);
		const FVector2D KillerSize = TextSize(Entry.Killer, 0.8f);
		const float Total = VictimSize.X + WeaponSize.X + KillerSize.X;
		const bool bMine = Entry.KillerId == MyId || Entry.VictimId == MyId;
		Rect(Right - Total - 10.f * S(), Y - 2.f * S(), Total + 16.f * S(), 26.f * S(), WithAlpha(bMine ? FLinearColor(0.3f, 0.25f, 0.05f, 0.6f) : Panel, A));
		float X = Right - Total;
		Text(Entry.Killer, X, Y, WithAlpha(RelColor(Entry.KillerTeam), A), 0.8f);
		X += KillerSize.X;
		Text(Weapon, X, Y + 2.f * S(), WithAlpha(White, A * 0.8f), 0.7f);
		X += WeaponSize.X;
		Text(Entry.Victim, X, Y, WithAlpha(RelColor(Entry.VictimTeam), A), 0.8f);
		Y += 30.f * S();
	}
}

void AZSHUD::DrawAnnouncements(AZSGameState* GS)
{
	float Y = Canvas->ClipY * 0.22f;
	for (const FZSAnnouncement& A : GS->Announcements)
	{
		const float Age = Now - A.LocalTime;
		if (Age > 4.f)
		{
			continue;
		}
		const float Alpha = FMath::Min(1.f, (4.f - Age) * 1.5f);
		const float Pop = 1.f + 0.25f * FMath::Max(0.f, 1.f - Age * 5.f);
		FLinearColor Color = Gold;
		if (A.Team >= 0)
		{
			Color = GS->IsTeamMode() && GS->Mode != EZSMode::Duos ? (A.Team == MyTeam() ? Friendly : Hostile) : ZS::TeamColor(A.Team);
		}
		Text(A.Text, Canvas->ClipX * 0.5f, Y, WithAlpha(Color, Alpha), 1.3f * Pop, true, GEngine->GetLargeFont());
		Y += 52.f * S();
	}
}

void AZSHUD::DrawPopups()
{
	float Y = Canvas->ClipY * 0.5f + 110.f * S();
	for (int32 Index = PC->ScorePopups.Num() - 1; Index >= 0; --Index)
	{
		const FZSScorePopup& Popup = PC->ScorePopups[Index];
		const float Age = Now - Popup.Time;
		if (Age > 2.2f)
		{
			continue;
		}
		const float A = FMath::Min(1.f, (2.2f - Age) * 2.f);
		const FString Label = Popup.Points > 0 ? FString::Printf(TEXT("%s  +%d"), *Popup.Text, Popup.Points) : Popup.Text;
		Text(Label, Canvas->ClipX * 0.5f, Y, WithAlpha(Popup.Points >= 100 ? Gold : White, A), 0.9f, true);
		Y += 26.f * S();
	}
}

// ---------------------------------------------------------------------------- world markers

void AZSHUD::DrawObjectives(AZSCharacter* Character, AZSGameState* GS)
{
	if (!GS)
	{
		return;
	}
	const int32 Team = MyTeam();
	for (TActorIterator<AZSFlag> It(GetWorld()); It; ++It)
	{
		const AZSFlag* Flag = *It;
		if (Flag->GetCarrier() == Character)
		{
			Text(TEXT("YOU HAVE THE FLAG - RETURN TO BASE"), Canvas->ClipX * 0.5f, Canvas->ClipY * 0.68f, Gold, 1.f, true);
			continue;
		}
		FString Label;
		const bool bOurs = Flag->GetTeam() == Team;
		switch (Flag->GetState())
		{
		case EZSFlagState::Home: Label = bOurs ? TEXT("DEFEND") : TEXT("CAPTURE"); break;
		case EZSFlagState::Carried: Label = bOurs ? TEXT("KILL CARRIER") : TEXT("ESCORT"); break;
		case EZSFlagState::Dropped: Label = bOurs ? TEXT("RETURN") : TEXT("TAKE"); break;
		}
		Marker(Flag->GetFlagLocation() + FVector(0.f, 0.f, 280.f), Label, RelColor(Flag->GetTeam()), true);
	}
	for (TActorIterator<AZSBombSite> It(GetWorld()); It; ++It)
	{
		const bool bAttacker = Team == GS->AttackingTeam;
		Marker(It->GetActorLocation() + FVector(0.f, 0.f, 250.f), It->GetSiteName(), bAttacker ? Hostile : Friendly, true);
	}
	for (TActorIterator<AZSBomb> It(GetWorld()); It; ++It)
	{
		const AZSBomb* Bomb = *It;
		if (Bomb->GetState() == EZSBombState::Dropped && Team == GS->AttackingTeam)
		{
			Marker(Bomb->GetBombLocation() + FVector(0.f, 0.f, 80.f), TEXT("BOMB"), Gold, true);
		}
		else if (Bomb->GetState() == EZSBombState::Planted)
		{
			Marker(Bomb->GetBombLocation() + FVector(0.f, 0.f, 80.f), Team == GS->AttackingTeam ? TEXT("GUARD") : TEXT("DEFUSE"), Hostile, true);
		}
		else if (Bomb->GetState() == EZSBombState::Carried && Bomb->GetCarrier() == Character)
		{
			Text(TEXT("YOU HAVE THE BOMB"), Canvas->ClipX - 40.f * S(), Canvas->ClipY - 190.f * S(), Gold, 0.85f, false, nullptr, true);
		}
	}
}

void AZSHUD::DrawNameTags(AZSCharacter* Character, AZSGameState* GS)
{
	if (!GS)
	{
		return;
	}
	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		AZSCharacter* Other = *It;
		if (Other == Character || !Other->IsAlive() || !Other->GetPlayerState())
		{
			continue;
		}
		if (!Mine || GS->AreEnemies(Mine, Other->GetPlayerState()))
		{
			continue;
		}
		const float Dist = FVector::Dist(Other->GetActorLocation(), Character->GetActorLocation());
		if (Dist > 9000.f)
		{
			continue;
		}
		FVector2D Screen;
		if (WorldToScreen(Other->GetActorLocation() + FVector(0.f, 0.f, 135.f), Screen))
		{
			Text(Other->GetPlayerState()->GetPlayerName(), Screen.X, Screen.Y, WithAlpha(RelColor(Other->GetTeam()), FMath::Clamp(1.5f - Dist / 9000.f, 0.3f, 1.f)), 0.7f, true);
		}
	}
}

void AZSHUD::DrawInteract(AZSCharacter* Character, AZSGameState* GS)
{
	if (!GS || GS->Mode != EZSMode::SND)
	{
		return;
	}
	const float CX = Canvas->ClipX * 0.5f;
	const float Y = Canvas->ClipY * 0.62f;
	const bool bAttacker = MyTeam() == GS->AttackingTeam;
	FString Prompt;
	for (TActorIterator<AZSBomb> It(GetWorld()); It; ++It)
	{
		const AZSBomb* Bomb = *It;
		if (bAttacker && Bomb->GetCarrier() == Character && GS->RoundPhase == EZSRoundPhase::Live)
		{
			for (TActorIterator<AZSBombSite> Site(GetWorld()); Site; ++Site)
			{
				if (FVector::Dist2D(Site->GetActorLocation(), Character->GetActorLocation()) < AZSBombSite::PlantRadius)
				{
					Prompt = FString::Printf(TEXT("Hold [F] to plant the bomb at %s"), *Site->GetSiteName());
				}
			}
		}
		else if (!bAttacker && Bomb->GetState() == EZSBombState::Planted && FVector::Dist(Bomb->GetBombLocation() + FVector(0.f, 0.f, 90.f), Character->GetActorLocation()) < 220.f)
		{
			Prompt = TEXT("Hold [F] to defuse the bomb");
		}
	}
	if (Character->GetInteractType() != EZSInteract::None)
	{
		const float W = 300.f * S();
		Text(Character->GetInteractType() == EZSInteract::Plant ? TEXT("PLANTING...") : TEXT("DEFUSING..."), CX, Y - 30.f * S(), Gold, 0.9f, true);
		Bar(CX - W * 0.5f, Y, W, 12.f * S(), Character->GetInteractProgress(), Gold, FLinearColor(0.f, 0.f, 0.f, 0.6f));
	}
	else if (!Prompt.IsEmpty())
	{
		Text(Prompt, CX, Y, White, 0.9f, true);
	}
}

// ---------------------------------------------------------------------------- full-screen states

void AZSHUD::DrawScoreboard(AZSGameState* GS, bool bFinal)
{
	const float W = 980.f * S();
	const float X = (Canvas->ClipX - W) * 0.5f;
	float Y = bFinal ? Canvas->ClipY * 0.3f : Canvas->ClipY * 0.15f;
	TArray<AZSPlayerState*> Players = GS->GetSortedPlayers();
	const float RowH = 30.f * S();
	Rect(X - 10.f * S(), Y - 50.f * S(), W + 20.f * S(), RowH * (Players.Num() + 2) + 40.f * S(), FLinearColor(0.f, 0.f, 0.05f, 0.78f));
	Text(FString::Printf(TEXT("%s  -  %s"), *ZS::ModeName(GS->Mode).ToUpper(), AZSMapGenerator::Find(this) ? *AZSMapGenerator::Find(this)->GetMapName() : TEXT("")), X, Y - 42.f * S(), Gold, 0.95f);
	const float Cols[] = { 0.f, 470.f, 590.f, 680.f, 770.f, 860.f, 940.f };
	const TCHAR* Heads[] = { TEXT("PLAYER"), TEXT("SCORE"), TEXT("K"), TEXT("D"), TEXT("A"), TEXT("OBJ"), TEXT("PING") };
	for (int32 C = 0; C < 7; ++C)
	{
		Text(Heads[C], X + Cols[C] * S(), Y, WithAlpha(White, 0.6f), 0.7f);
	}
	Y += RowH;
	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();
	for (const AZSPlayerState* PS : Players)
	{
		const bool bMe = PS == Mine;
		if (bMe)
		{
			Rect(X - 6.f * S(), Y - 2.f * S(), W + 12.f * S(), RowH, FLinearColor(0.4f, 0.32f, 0.05f, 0.5f));
		}
		const FLinearColor Color = RelColor(PS->Team);
		Rect(X, Y + 4.f * S(), 6.f * S(), RowH - 12.f * S(), Color);
		const FString Name = PS->GetPlayerName() + (PS->bIsBotPlayer ? TEXT("  [BOT]") : TEXT("")) + (GS->Mode == EZSMode::SND && !PS->bAliveThisRound ? TEXT("  (dead)") : TEXT(""));
		Text(Name, X + 16.f * S(), Y, bMe ? Gold : White, 0.8f);
		Text(FString::Printf(TEXT("%d"), PS->GetScoreInt()), X + Cols[1] * S(), Y, White, 0.8f);
		Text(FString::Printf(TEXT("%d"), PS->Kills), X + Cols[2] * S(), Y, White, 0.8f);
		Text(FString::Printf(TEXT("%d"), PS->Deaths), X + Cols[3] * S(), Y, White, 0.8f);
		Text(FString::Printf(TEXT("%d"), PS->Assists), X + Cols[4] * S(), Y, White, 0.8f);
		Text(FString::Printf(TEXT("%d"), PS->Objectives), X + Cols[5] * S(), Y, White, 0.8f);
		Text(PS->bIsBotPlayer ? TEXT("-") : FString::Printf(TEXT("%d"), FMath::RoundToInt(PS->GetPingInMilliseconds())), X + Cols[6] * S(), Y, White, 0.8f);
		Y += RowH;
	}
}

void AZSHUD::DrawDeathScreen(AZSGameState* GS)
{
	const float CX = Canvas->ClipX * 0.5f;
	if (PC->bSpectatingRound)
	{
		Text(TEXT("ELIMINATED"), CX, Canvas->ClipY * 0.72f, Hostile, 1.3f, true, GEngine->GetLargeFont());
		Text(TEXT("Waiting for the next round  -  [Fire] spectate a teammate"), CX, Canvas->ClipY * 0.72f + 50.f * S(), WithAlpha(White, 0.8f), 0.8f, true);
		return;
	}
	if (PC->DeathTime < 0.f)
	{
		return;
	}
	Rect(0.f, Canvas->ClipY * 0.68f, Canvas->ClipX, 120.f * S(), FLinearColor(0.f, 0.f, 0.f, 0.45f));
	const FString Killer = PC->KilledByName.IsEmpty() ? TEXT("You died") : FString::Printf(TEXT("Killed by %s"), *PC->KilledByName);
	Text(Killer, CX, Canvas->ClipY * 0.68f + 14.f * S(), Hostile, 1.3f, true, GEngine->GetLargeFont());
	if (!PC->KilledByWeapon.IsEmpty())
	{
		Text(PC->KilledByWeapon, CX, Canvas->ClipY * 0.68f + 60.f * S(), WithAlpha(White, 0.8f), 0.8f, true);
	}
	const float Left = PC->GetRespawnSecondsLeft();
	Text(Left > 0.f ? FString::Printf(TEXT("Respawning in %.1f"), Left) : TEXT("Respawning..."), CX, Canvas->ClipY * 0.68f + 86.f * S(), Gold, 0.8f, true);
}

void AZSHUD::DrawPauseMenu()
{
	Rect(0.f, 0.f, Canvas->ClipX, Canvas->ClipY, FLinearColor(0.f, 0.f, 0.03f, 0.6f));
	const float CX = Canvas->ClipX * 0.5f;
	float Y = Canvas->ClipY * 0.3f;
	const UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	if (PC->bPauseClassPicker)
	{
		Text(TEXT("CHOOSE CLASS"), CX, Y, Gold, 1.4f, true, GEngine->GetLargeFont());
		Text(TEXT("Applies now if you just spawned, otherwise on your next life"), CX, Y + 50.f * S(), WithAlpha(White, 0.7f), 0.7f, true);
		Y += 100.f * S();
		for (int32 Index = 0; Index < ZS_NUM_CLASSES; ++Index)
		{
			const bool bSel = Index == PC->PauseCursor;
			const FZSLoadout* L = GI && GI->Loadouts.IsValidIndex(Index) ? &GI->Loadouts[Index] : nullptr;
			Rect(CX - 300.f * S(), Y - 6.f * S(), 600.f * S(), 64.f * S(), bSel ? FLinearColor(0.9f, 0.65f, 0.1f, 0.85f) : Panel);
			Text(L ? L->Name : FString::Printf(TEXT("Class %d"), Index + 1), CX, Y, White, 1.f, true);
			if (L)
			{
				const FZSWeaponDef* P = ZSWeaponDB::FindWeapon(L->Primary.WeaponId);
				const FZSWeaponDef* Sd = ZSWeaponDB::FindWeapon(L->Secondary.WeaponId);
				Text(FString::Printf(TEXT("%s  +  %s"), P ? *P->Name : TEXT("?"), Sd ? *Sd->Name : TEXT("?")), CX, Y + 30.f * S(), WithAlpha(White, 0.8f), 0.7f, true);
			}
			Y += 76.f * S();
		}
		Text(TEXT("[W/S] select   [Enter] confirm   [Esc] back"), CX, Y + 20.f * S(), WithAlpha(White, 0.6f), 0.7f, true);
		return;
	}
	Text(TEXT("PAUSED"), CX, Y, Gold, 1.6f, true, GEngine->GetLargeFont());
	Text(TEXT("(the match keeps going)"), CX, Y + 56.f * S(), WithAlpha(White, 0.6f), 0.7f, true);
	Y += 110.f * S();
	const TCHAR* Items[] = { TEXT("RESUME"), TEXT("CHANGE CLASS"), TEXT("QUIT TO MENU") };
	for (int32 Index = 0; Index < 3; ++Index)
	{
		const bool bSel = Index == PC->PauseCursor;
		Rect(CX - 220.f * S(), Y - 6.f * S(), 440.f * S(), 46.f * S(), bSel ? FLinearColor(0.9f, 0.65f, 0.1f, 0.85f) : Panel);
		Text(Items[Index], CX, Y, White, 1.f, true);
		Y += 58.f * S();
	}
	Text(TEXT("[W/S] select   [Enter] confirm   [Esc] resume"), CX, Y + 20.f * S(), WithAlpha(White, 0.6f), 0.7f, true);
}

void AZSHUD::DrawMatchOver(AZSGameState* GS)
{
	Rect(0.f, 0.f, Canvas->ClipX, Canvas->ClipY, FLinearColor(0.f, 0.f, 0.02f, 0.55f));
	const AZSPlayerState* Mine = PC->GetPlayerState<AZSPlayerState>();
	FString Title = TEXT("DRAW");
	FLinearColor Color = White;
	if (GS->WinningPlayer)
	{
		const bool bWon = GS->WinningPlayer == Mine;
		Title = bWon ? TEXT("VICTORY") : TEXT("DEFEAT");
		Color = bWon ? Gold : Hostile;
	}
	else if (GS->WinningTeam >= 0)
	{
		const bool bWon = GS->WinningTeam == MyTeam();
		Title = bWon ? TEXT("VICTORY") : TEXT("DEFEAT");
		Color = bWon ? Gold : Hostile;
	}
	Text(Title, Canvas->ClipX * 0.5f, Canvas->ClipY * 0.1f, Color, 3.f, true, GEngine->GetLargeFont());
	const FString Sub = GS->WinningPlayer ? FString::Printf(TEXT("%s wins the match"), *GS->WinningPlayer->GetPlayerName())
		: (GS->WinningTeam >= 0 ? FString::Printf(TEXT("%s team wins the match"), *ZS::TeamName(GS->WinningTeam)) : TEXT("Nobody wins this time"));
	Text(Sub, Canvas->ClipX * 0.5f, Canvas->ClipY * 0.1f + 110.f * S(), WithAlpha(White, 0.85f), 1.f, true);
	Text(TEXT("Next map is being generated shortly..."), Canvas->ClipX * 0.5f, Canvas->ClipY * 0.1f + 150.f * S(), WithAlpha(White, 0.6f), 0.75f, true);
	DrawScoreboard(GS, true);
	if (PC->IsMenuOpen())
	{
		DrawPauseMenu();
	}
}
