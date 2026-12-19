#pragma once

#include "CoreMinimal.h"
#include "GameFramework/HUD.h"
#include "ZSMenuHUD.generated.h"

class UFont;

/** Draws the front-end menus (state lives in AZSMenuPlayerController). */
UCLASS()
class AZSMenuHUD : public AHUD
{
	GENERATED_BODY()

public:
	virtual void DrawHUD() override;

private:
	void Text(const FString& InText, float X, float Y, const FLinearColor& Color, float Scale = 1.f, bool bCenter = false, UFont* Font = nullptr);
	void Rect(float X, float Y, float W, float H, const FLinearColor& Color);
	void DrawStats(float X, float Y, float W);
	void DrawSearching(float X, float Y);
	void DrawParty(float X, float Y);

	float UIScale = 1.f;
};
