#include "UI/ZSMenuHUD.h"
#include "Player/ZSMenuPlayerController.h"
#include "Core/ZSGameInstance.h"
#include "Online/ZSSessionSubsystem.h"
#include "Online/ZSParty.h"
#include "Weapons/ZSWeaponData.h"
#include "Engine/Canvas.h"
#include "Engine/Engine.h"
#include "Engine/Font.h"
#include "CanvasItem.h"

namespace
{
	const FLinearColor White(1.f, 1.f, 1.f, 1.f);
	const FLinearColor Dim(1.f, 1.f, 1.f, 0.6f);
	const FLinearColor Accent(1.f, 0.78f, 0.15f, 1.f);
	const FLinearColor Good(0.35f, 0.95f, 0.45f, 1.f);
	const FLinearColor Bad(1.f, 0.35f, 0.3f, 1.f);
}

void AZSMenuHUD::Text(const FString& InText, float X, float Y, const FLinearColor& Color, float Scale, bool bCenter, UFont* Font)
{
	if (!Canvas || InText.IsEmpty())
	{
		return;
	}
	UFont* Use = Font ? Font : GEngine->GetMediumFont();
	FCanvasTextItem Item(FVector2D(X, Y), FText::FromString(InText), Use, Color);
	Item.Scale = FVector2D(Scale * UIScale);
	Item.bOutlined = true;
	Item.OutlineColor = FLinearColor(0.f, 0.f, 0.f, 0.7f * Color.A);
	if (bCenter)
	{
		Item.Position.X -= Use->GetStringSize(*InText) * Scale * UIScale * 0.5f;
	}
	Canvas->DrawItem(Item);
}

void AZSMenuHUD::Rect(float X, float Y, float W, float H, const FLinearColor& Color)
{
	FCanvasTileItem Tile(FVector2D(X, Y), FVector2D(W, H), Color);
	Tile.BlendMode = SE_BLEND_Translucent;
	Canvas->DrawItem(Tile);
}

void AZSMenuHUD::DrawHUD()
{
	Super::DrawHUD();
	AZSMenuPlayerController* PC = Cast<AZSMenuPlayerController>(GetOwningPlayerController());
	if (!Canvas || !PC)
	{
		return;
	}
	UIScale = Canvas->ClipY / 1080.f;
	const float S = UIScale;
	const float Now = GetWorld()->GetTimeSeconds();

	// Left panel
	const float PanelW = 720.f * S;
	Rect(0.f, 0.f, PanelW, Canvas->ClipY, FLinearColor(0.02f, 0.04f, 0.12f, 0.72f));
	Rect(PanelW, 0.f, 6.f * S, Canvas->ClipY, Accent);

	float X = 70.f * S;
	float Y = 70.f * S;
	if (PC->Screen == EZSMenuScreen::Main)
	{
		Text(TEXT("ZEKK"), X, Y, White, 3.2f, false, GEngine->GetLargeFont());
		Text(TEXT("STRIKE"), X + 250.f * S, Y, Accent, 3.2f, false, GEngine->GetLargeFont());
		Text(TEXT("Stylised mayhem. Serious gunplay."), X, Y + 110.f * S, Dim, 0.9f);
		Y += 200.f * S;
	}
	else
	{
		Text(PC->GetTitle(), X, Y, Accent, 2.f, false, GEngine->GetLargeFont());
		Y += 110.f * S;
	}

	const TArray<FZSMenuRow> Rows = PC->BuildRows();
	FString Hint;
	for (int32 Index = 0; Index < Rows.Num(); ++Index)
	{
		const FZSMenuRow& Row = Rows[Index];
		const bool bSel = Index == PC->Cursor;
		const float RowH = 54.f * S;
		if (bSel)
		{
			const float Pulse = 0.85f + 0.15f * FMath::Sin(Now * 5.f);
			Rect(X - 20.f * S, Y - 6.f * S, PanelW - X - 30.f * S, RowH - 6.f * S, FLinearColor(1.f, 0.7f, 0.1f, 0.85f * Pulse));
			Hint = Row.Hint;
		}
		Text(Row.Label, X, Y, bSel ? FLinearColor(0.05f, 0.05f, 0.1f) : White, 1.05f);
		if (!Row.Value.IsEmpty())
		{
			const FString Val = Row.bAdjustable ? FString::Printf(TEXT("<  %s  >"), *Row.Value) : Row.Value;
			Text(Val, PanelW - 320.f * S, Y + 2.f * S, bSel ? FLinearColor(0.05f, 0.05f, 0.1f) : Accent, 0.9f, true);
		}
		Y += RowH;
	}
	if (!Hint.IsEmpty())
	{
		Text(Hint, X, Y + 20.f * S, Dim, 0.75f);
	}

	if (PC->Screen == EZSMenuScreen::Gunsmith)
	{
		DrawStats(PanelW + 60.f * S, Canvas->ClipY * 0.62f, 520.f * S);
	}
	if (PC->Screen == EZSMenuScreen::Searching)
	{
		DrawSearching(X, Y + 80.f * S);
	}
	if (PC->Screen == EZSMenuScreen::Party)
	{
		DrawParty(PanelW + 60.f * S, 110.f * S);
	}
	if (PC->Screen == EZSMenuScreen::PartyBrowse)
	{
		const UZSSessionSubsystem* Sessions = GetGameInstance() ? GetGameInstance()->GetSubsystem<UZSSessionSubsystem>() : nullptr;
		if (Sessions && !Sessions->GetStatusText().IsEmpty())
		{
			const int32 Dots = Sessions->IsBusy() ? static_cast<int32>(Now * 2.f) % 4 : 0;
			Text(Sessions->GetStatusText() + FString::ChrN(Dots, TEXT('.')), X, Y + 70.f * S, Dim, 0.8f);
		}
	}
	if (PC->Screen == EZSMenuScreen::Main)
	{
		const UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
		if (GI && GI->Loadouts.Num() > 0)
		{
			const FZSLoadout& L = GI->GetActiveLoadout();
			Text(FString::Printf(TEXT("Class: %s"), *L.Name), PanelW + 60.f * S, Canvas->ClipY - 140.f * S, White, 1.f);
			Text(FString::Printf(TEXT("Playing as %s"), *GI->User.PlayerName), PanelW + 60.f * S, Canvas->ClipY - 100.f * S, Dim, 0.8f);
		}
	}

	// Toast
	if (Now - PC->ToastTime < 2.5f)
	{
		const float A = FMath::Min(1.f, (2.5f - (Now - PC->ToastTime)) * 2.f);
		Text(PC->Toast, Canvas->ClipX * 0.5f + PanelW * 0.5f, Canvas->ClipY * 0.12f, FLinearColor(1.f, 0.85f, 0.3f, A), 1.f, true);
	}
	Text(PC->GetFooter(), X, Canvas->ClipY - 60.f * S, Dim, 0.7f);
}

void AZSMenuHUD::DrawStats(float X, float Y, float W)
{
	const AZSMenuPlayerController* PC = Cast<AZSMenuPlayerController>(GetOwningPlayerController());
	const FZSWeaponBuild* Build = PC ? PC->GetEditedBuild() : nullptr;
	const FZSWeaponDef* Def = Build ? ZSWeaponDB::FindWeapon(Build->WeaponId) : nullptr;
	if (!Def)
	{
		return;
	}
	const float S = UIScale;
	FZSWeaponBuild Bare;
	Bare.WeaponId = Build->WeaponId;
	const FZSDisplayStats Base = ZSWeaponDB::DisplayStats(ZSWeaponDB::ResolveStats(Bare));
	const FZSDisplayStats Now = ZSWeaponDB::DisplayStats(ZSWeaponDB::ResolveStats(*Build));
	const FZSWeaponStats Stats = ZSWeaponDB::ResolveStats(*Build);

	Rect(X - 20.f * S, Y - 70.f * S, W + 40.f * S, 400.f * S, FLinearColor(0.02f, 0.04f, 0.12f, 0.7f));
	Text(FString::Printf(TEXT("%s  -  %s"), *Def->Name, *ZSWeaponDB::ClassName(Def->Class)), X, Y - 60.f * S, White, 1.1f);
	Text(FString::Printf(TEXT("%d RPM   %d round mag   %s"), FMath::RoundToInt(Stats.RPM), Stats.MagSize,
		Stats.FireMode == EZSFireMode::Auto ? TEXT("Full auto") : (Stats.FireMode == EZSFireMode::Burst ? TEXT("Burst") : TEXT("Semi auto"))), X, Y - 28.f * S, Accent, 0.75f);
	for (int32 Index = 0; Index < 6; ++Index)
	{
		const float Row = Y + 14.f * S + Index * 44.f * S;
		Text(FZSDisplayStats::Label(Index), X, Row, White, 0.8f);
		const float BarX = X + 190.f * S;
		const float BarW = W - 190.f * S;
		const float B = FMath::Clamp(Base.Values[Index], 0.f, 1.f);
		const float N = FMath::Clamp(Now.Values[Index], 0.f, 1.f);
		Rect(BarX, Row + 6.f * S, BarW, 12.f * S, FLinearColor(0.f, 0.f, 0.f, 0.5f));
		Rect(BarX, Row + 6.f * S, BarW * FMath::Min(B, N), 12.f * S, White);
		if (N > B)
		{
			Rect(BarX + BarW * B, Row + 6.f * S, BarW * (N - B), 12.f * S, Good);
		}
		else if (B > N)
		{
			Rect(BarX + BarW * N, Row + 6.f * S, BarW * (B - N), 12.f * S, Bad);
		}
	}
	const FName Hovered = PC->GetHoveredAttachment();
	if (const FZSAttachmentDef* Att = ZSWeaponDB::FindAttachment(Hovered))
	{
		Text(Att->Name, X, Y + 290.f * S, Accent, 0.9f);
		Text(ZSWeaponDB::DescribeMods(*Att), X, Y + 320.f * S, Dim, 0.7f);
	}
}

void AZSMenuHUD::DrawSearching(float X, float Y)
{
	const UZSSessionSubsystem* Sessions = GetGameInstance() ? GetGameInstance()->GetSubsystem<UZSSessionSubsystem>() : nullptr;
	const float S = UIScale;
	const float Now = GetWorld()->GetTimeSeconds();
	const int32 Dots = static_cast<int32>(Now * 2.f) % 4;
	Text((Sessions ? Sessions->GetStatusText() : FString(TEXT("Searching"))) + FString::ChrN(Dots, TEXT('.')), X, Y, White, 1.f);
	if (Sessions && Sessions->IsPartyLaunch())
	{
		Text(TEXT("PARTY MATCH"), X, Y - 44.f * S, FLinearColor(1.f, 0.75f, 0.2f), 0.9f);
		Text(TEXT("The party member with the best connection to everyone hosts;"), X, Y + 50.f * S, Dim, 0.7f);
		Text(TEXT("the rest of the party joins them on the same team."), X, Y + 76.f * S, Dim, 0.7f);
		return;
	}
	if (Sessions && Sessions->IsMigrating())
	{
		Text(TEXT("HOST MIGRATION"), X, Y - 44.f * S, FLinearColor(1.f, 0.75f, 0.2f), 0.9f);
		Text(TEXT("The host left. The player with the best connection takes over hosting"), X, Y + 50.f * S, Dim, 0.7f);
		Text(TEXT("on their PC - same map, scores and clock. Everyone else rejoins them."), X, Y + 76.f * S, Dim, 0.7f);
		return;
	}
	if (Sessions && Sessions->IsPartyTask())
	{
		Text(TEXT("Party lobbies are hosted on the party leader's PC."), X, Y + 50.f * S, Dim, 0.7f);
		return;
	}
	Text(TEXT("Lobbies are ranked by ping: you join the host with the best connection,"), X, Y + 50.f * S, Dim, 0.7f);
	Text(TEXT("or become the host yourself if nobody close is playing."), X, Y + 76.f * S, Dim, 0.7f);
}

void AZSMenuHUD::DrawParty(float X, float Y)
{
	const AZSMenuPlayerController* PC = Cast<AZSMenuPlayerController>(GetOwningPlayerController());
	const AZSPartyState* GS = PC ? PC->GetPartyState() : nullptr;
	if (!GS)
	{
		return;
	}
	const float S = UIScale;
	const float W = 620.f * S;
	const TArray<AZSPartyPlayerState*> Members = GS->GetMembers();
	const float H = (250.f + 46.f * AZSPartyGameMode::MaxPartySize) * S;
	Rect(X - 24.f * S, Y - 20.f * S, W, H, FLinearColor(0.02f, 0.04f, 0.12f, 0.6f));

	Text(FString::Printf(TEXT("PARTY CODE  %s"), *GS->PartyCode), X, Y, Accent, 1.2f);
	Text(FString::Printf(TEXT("%d / %d"), Members.Num(), AZSPartyGameMode::MaxPartySize), X + W - 150.f * S, Y + 6.f * S, Dim, 0.9f);
	Y += 56.f * S;

	// What the leader picked (members cannot change it).
	const FZSMatchSettings& M = GS->Settings;
	Text(FString::Printf(TEXT("%s  -  %s map  -  %d players  -  %s bots"), *ZS::ModeName(M.Mode), *ZS::MapSizeName(M.MapSize),
		FMath::Max(M.LobbySize, Members.Num()), *ZS::DifficultyName(M.BotDifficulty)), X, Y, White, 0.8f);
	Y += 32.f * S;
	Text(GS->bPrivateMatch ? TEXT("Private match: your party + bots") : TEXT("Public match: open slots go to quickplay players"), X, Y, Dim, 0.7f);
	Y += 50.f * S;

	for (const AZSPartyPlayerState* Member : Members)
	{
		const bool bMe = Member == PC->GetPartyMember();
		Rect(X - 8.f * S, Y - 4.f * S, W - 32.f * S, 40.f * S, bMe ? FLinearColor(1.f, 0.7f, 0.1f, 0.18f) : FLinearColor(1.f, 1.f, 1.f, 0.05f));
		Text(Member->GetPlayerName(), X, Y, White, 0.9f);
		FString Tag;
		FLinearColor TagColor = Good;
		if (Member->bLeader)
		{
			Tag = TEXT("LEADER");
			TagColor = Accent;
		}
		else if (Member->bReady)
		{
			Tag = TEXT("READY");
		}
		else
		{
			Tag = TEXT("NOT READY");
			TagColor = Bad;
		}
		Text(Tag, X + 300.f * S, Y + 2.f * S, TagColor, 0.75f);
		const FString Ping = Member->bLeader ? TEXT("lobby host") : FString::Printf(TEXT("%d ms"), FMath::RoundToInt(Member->GetPingInMilliseconds()));
		Text(Ping, X + 450.f * S, Y + 2.f * S, Dim, 0.75f);
		Y += 46.f * S;
	}
	for (int32 Empty = Members.Num(); Empty < AZSPartyGameMode::MaxPartySize; ++Empty)
	{
		Text(TEXT("- open -"), X, Y, FLinearColor(1.f, 1.f, 1.f, 0.25f), 0.8f);
		Y += 46.f * S;
	}

	Y += 10.f * S;
	if (!GS->StatusText.IsEmpty())
	{
		const float Now = GetWorld()->GetTimeSeconds();
		const int32 Dots = GS->Phase != EZSPartyPhase::Lobby ? static_cast<int32>(Now * 2.f) % 4 : 0;
		Text(GS->StatusText + FString::ChrN(Dots, TEXT('.')), X, Y, GS->Phase == EZSPartyPhase::Lobby ? Dim : Accent, 0.8f);
	}
	Text(TEXT("The match is hosted by whoever has the best connection to the whole party."), X, Y + 36.f * S, Dim, 0.65f);
}
