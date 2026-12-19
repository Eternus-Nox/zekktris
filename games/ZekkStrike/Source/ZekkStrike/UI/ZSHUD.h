#pragma once

#include "CoreMinimal.h"
#include "GameFramework/HUD.h"
#include "ZSHUD.generated.h"

class AZSPlayerController;
class AZSCharacter;
class AZSGameState;
class UFont;

/**
 * In-match HUD, drawn with Canvas so it needs no widget assets: crosshair, hitmarkers,
 * scope, health/ammo, radar minimap, score bar, killfeed, announcements, score popups,
 * objective markers, damage direction, scoreboard, death screen and the pause menu.
 */
UCLASS()
class AZSHUD : public AHUD
{
	GENERATED_BODY()

public:
	virtual void DrawHUD() override;

protected:
	// Helpers
	float S() const { return UIScale; }
	void Text(const FString& InText, float X, float Y, const FLinearColor& Color, float Scale = 1.f, bool bCenter = false, UFont* Font = nullptr, bool bRight = false);
	FVector2D TextSize(const FString& InText, float Scale = 1.f, UFont* Font = nullptr) const;
	void Rect(float X, float Y, float W, float H, const FLinearColor& Color);
	void Line(float X0, float Y0, float X1, float Y1, const FLinearColor& Color, float Thickness = 2.f);
	void Bar(float X, float Y, float W, float H, float Fraction, const FLinearColor& Fill, const FLinearColor& Back);
	bool WorldToScreen(const FVector& World, FVector2D& OutScreen) const;
	void Marker(const FVector& World, const FString& Label, const FLinearColor& Color, bool bClampToEdge);

	void DrawCrosshair(AZSCharacter* Character);
	void DrawScope(AZSCharacter* Character);
	void DrawHitMarker();
	void DrawDamage(AZSCharacter* Character);
	void DrawVitals(AZSCharacter* Character);
	void DrawRadar(AZSCharacter* Character, AZSGameState* GS);
	void DrawScoreBar(AZSGameState* GS);
	void DrawKillFeed(AZSGameState* GS);
	void DrawAnnouncements(AZSGameState* GS);
	void DrawPopups();
	void DrawObjectives(AZSCharacter* Character, AZSGameState* GS);
	void DrawNameTags(AZSCharacter* Character, AZSGameState* GS);
	void DrawInteract(AZSCharacter* Character, AZSGameState* GS);
	void DrawScoreboard(AZSGameState* GS, bool bFinal);
	void DrawDeathScreen(AZSGameState* GS);
	void DrawPauseMenu();
	void DrawMatchOver(AZSGameState* GS);
	void DrawHostMigration(AZSGameState* GS);

	int32 MyTeam() const;
	FLinearColor RelColor(int32 Team) const;

	AZSPlayerController* PC = nullptr;
	float UIScale = 1.f;
	float Now = 0.f;
};
