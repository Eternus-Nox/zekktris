#include "Player/ZSMenuPlayerController.h"
#include "Core/ZSInput.h"
#include "Core/ZSGameInstance.h"
#include "Game/ZSMenuGameMode.h"
#include "Online/ZSSessionSubsystem.h"
#include "Weapons/ZSWeaponData.h"
#include "FX/ZSAudio.h"
#include "EnhancedInputComponent.h"
#include "EnhancedInputSubsystems.h"
#include "Engine/LocalPlayer.h"
#include "Engine/World.h"
#include "HAL/IConsoleManager.h"
#include "Kismet/KismetSystemLibrary.h"

namespace
{
	const TCHAR* ClassNames[] = {
		TEXT("Assault"), TEXT("Run & Gun"), TEXT("Overwatch"), TEXT("Rusher"), TEXT("Sniper"), TEXT("Flanker"),
		TEXT("Anchor"), TEXT("Breacher"), TEXT("Marksman"), TEXT("Objective"), TEXT("Custom") };
	const TCHAR* PlayerNames[] = {
		TEXT("Player"), TEXT("Zekk"), TEXT("Nox"), TEXT("Ghostly"), TEXT("Blaze"), TEXT("Viper"), TEXT("Rook"), TEXT("Nova"),
		TEXT("Frosty"), TEXT("Havok"), TEXT("Echo"), TEXT("Rogue"), TEXT("Sarge"), TEXT("Pixel") };

	constexpr int32 NumClassNames = UE_ARRAY_COUNT(ClassNames);
	constexpr int32 NumPlayerNames = UE_ARRAY_COUNT(PlayerNames);

	int32 Wrap(int32 Value, int32 Count)
	{
		return Count > 0 ? ((Value % Count) + Count) % Count : 0;
	}

	FString OnOff(bool b) { return b ? TEXT("On") : TEXT("Off"); }

	IConsoleVariable* VolumeVar()
	{
		return IConsoleManager::Get().FindConsoleVariable(TEXT("zs.Volume"));
	}
}

UZSGameInstance* AZSMenuPlayerController::GetGI() const
{
	return GetGameInstance<UZSGameInstance>();
}

void AZSMenuPlayerController::BeginPlay()
{
	Super::BeginPlay();
	if (!IsLocalController())
	{
		return;
	}
	SetInputMode(FInputModeGameOnly());
	bShowMouseCursor = false;
	if (!InputSet)
	{
		InputSet = NewObject<UZSInputSet>(this);
		InputSet->Build();
	}
	if (UEnhancedInputLocalPlayerSubsystem* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(GetLocalPlayer()))
	{
		Subsystem->ClearAllMappings();
		Subsystem->AddMappingContext(InputSet->MenuContext, 0);
	}
	Stage = GetWorld()->SpawnActor<AZSMenuStage>(AZSMenuStage::StaticClass(), FTransform(FVector(0.f, 0.f, 0.f)));
	if (Stage)
	{
		SetViewTarget(Stage);
	}
	RefreshPreview();
	if (UZSGameInstance* GI = GetGI())
	{
		if (!GI->PendingMenuMessage.IsEmpty())
		{
			ShowToast(GI->PendingMenuMessage);
			GI->PendingMenuMessage.Reset();
		}
		// The host of our match went away: carry the match on with someone else hosting.
		if (GI->bMigrationPending)
		{
			if (UZSSessionSubsystem* Sessions = GI->GetSubsystem<UZSSessionSubsystem>())
			{
				GoTo(EZSMenuScreen::Searching);
				Sessions->BeginMigration(GI->Migration);
			}
			else
			{
				GI->bMigrationPending = false;
			}
		}
	}
}

void AZSMenuPlayerController::SetupInputComponent()
{
	Super::SetupInputComponent();
	if (!InputSet)
	{
		InputSet = NewObject<UZSInputSet>(this);
		InputSet->Build();
	}
	if (UEnhancedInputComponent* Input = Cast<UEnhancedInputComponent>(InputComponent))
	{
		Input->BindAction(InputSet->MenuUp, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnUp);
		Input->BindAction(InputSet->MenuDown, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnDown);
		Input->BindAction(InputSet->MenuLeft, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnLeft);
		Input->BindAction(InputSet->MenuRight, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnRight);
		Input->BindAction(InputSet->MenuConfirm, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnConfirm);
		Input->BindAction(InputSet->MenuBack, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnBack);
		Input->BindAction(InputSet->MenuAlt, ETriggerEvent::Started, this, &AZSMenuPlayerController::OnAlt);
	}
}

void AZSMenuPlayerController::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	if (Screen == EZSMenuScreen::Searching)
	{
		const UZSSessionSubsystem* Sessions = GetGameInstance() ? GetGameInstance()->GetSubsystem<UZSSessionSubsystem>() : nullptr;
		if (Sessions && !Sessions->IsBusy() && Sessions->HasFailed())
		{
			ShowToast(Sessions->GetStatusText());
			GoTo(EZSMenuScreen::Play, 6);
		}
	}
}

void AZSMenuPlayerController::ShowToast(const FString& Message)
{
	Toast = Message;
	ToastTime = GetWorld()->GetTimeSeconds();
}

void AZSMenuPlayerController::GoTo(EZSMenuScreen NewScreen, int32 NewCursor)
{
	Screen = NewScreen;
	Cursor = NewCursor;
	RefreshPreview();
}

const FZSWeaponBuild* AZSMenuPlayerController::GetEditedBuild() const
{
	const UZSGameInstance* GI = GetGI();
	if (!GI || !GI->Loadouts.IsValidIndex(EditClass))
	{
		return nullptr;
	}
	const FZSLoadout& L = GI->Loadouts[EditClass];
	return bEditSecondary ? &L.Secondary : &L.Primary;
}

FZSWeaponBuild* AZSMenuPlayerController::GetEditedBuildMutable()
{
	UZSGameInstance* GI = GetGI();
	if (!GI || !GI->Loadouts.IsValidIndex(EditClass))
	{
		return nullptr;
	}
	FZSLoadout& L = GI->Loadouts[EditClass];
	return bEditSecondary ? &L.Secondary : &L.Primary;
}

void AZSMenuPlayerController::RefreshPreview()
{
	if (!Stage)
	{
		return;
	}
	const UZSGameInstance* GI = GetGI();
	switch (Screen)
	{
	case EZSMenuScreen::Gunsmith:
		if (const FZSWeaponBuild* Build = GetEditedBuild())
		{
			Stage->ShowWeapon(*Build);
		}
		break;
	case EZSMenuScreen::ClassEdit:
		if (GI && GI->Loadouts.IsValidIndex(EditClass))
		{
			const bool bSecondaryRows = Cursor == 3 || Cursor == 4;
			Stage->ShowWeapon(bSecondaryRows ? GI->Loadouts[EditClass].Secondary : GI->Loadouts[EditClass].Primary);
		}
		break;
	case EZSMenuScreen::Classes:
		if (GI && GI->Loadouts.IsValidIndex(Cursor))
		{
			Stage->ShowWeapon(GI->Loadouts[Cursor].Primary);
		}
		else
		{
			Stage->HideWeapon();
		}
		break;
	default:
		if (GI && GI->Loadouts.Num() > 0)
		{
			Stage->ShowWeapon(GI->GetActiveLoadout().Primary);
		}
		break;
	}
}

// ------------------------------------------------------------------------------- rows

FString AZSMenuPlayerController::GetTitle() const
{
	switch (Screen)
	{
	case EZSMenuScreen::Main: return TEXT("ZEKKSTRIKE");
	case EZSMenuScreen::Play: return TEXT("PLAY");
	case EZSMenuScreen::Searching: return TEXT("ONLINE");
	case EZSMenuScreen::Classes: return TEXT("CREATE A CLASS");
	case EZSMenuScreen::ClassEdit:
	{
		const UZSGameInstance* GI = GetGI();
		return GI && GI->Loadouts.IsValidIndex(EditClass) ? GI->Loadouts[EditClass].Name.ToUpper() : TEXT("CLASS");
	}
	case EZSMenuScreen::Gunsmith: return TEXT("GUNSMITH");
	case EZSMenuScreen::Settings: return TEXT("SETTINGS");
	}
	return FString();
}

FString AZSMenuPlayerController::GetFooter() const
{
	switch (Screen)
	{
	case EZSMenuScreen::Gunsmith:
		return TEXT("[W/S] select   [A/D] change   [R] remove   [Esc] done");
	case EZSMenuScreen::Play:
		return TEXT("[W/S] select   [A/D] change   [R] new random seed   [Enter] confirm   [Esc] back");
	case EZSMenuScreen::Settings:
		return TEXT("[W/S] select   [A/D] change   [R] random name   [Esc] save & back");
	default:
		return TEXT("[W/S] select   [Enter] confirm   [Esc] back");
	}
}

FName AZSMenuPlayerController::GetHoveredAttachment() const
{
	if (Screen != EZSMenuScreen::Gunsmith || Cursor < 1 || Cursor > ZS_NUM_SLOTS)
	{
		return NAME_None;
	}
	const FZSWeaponBuild* Build = GetEditedBuild();
	return Build ? Build->GetAttachment(static_cast<EZSSlot>(Cursor - 1)) : NAME_None;
}

TArray<FZSMenuRow> AZSMenuPlayerController::BuildRows() const
{
	TArray<FZSMenuRow> Rows;
	const UZSGameInstance* GI = GetGI();
	if (!GI)
	{
		return Rows;
	}
	auto Action = [&](const FString& Label, const FString& Hint = FString())
	{
		FZSMenuRow Row;
		Row.Label = Label;
		Row.bAction = true;
		Row.Hint = Hint;
		Rows.Add(Row);
	};
	auto Value = [&](const FString& Label, const FString& Val, const FString& Hint = FString())
	{
		FZSMenuRow Row;
		Row.Label = Label;
		Row.Value = Val;
		Row.bAdjustable = true;
		Row.Hint = Hint;
		Rows.Add(Row);
	};

	switch (Screen)
	{
	case EZSMenuScreen::Main:
		Action(TEXT("PLAY"), TEXT("Jump into a match on a freshly generated map."));
		Action(TEXT("CREATE A CLASS"), TEXT("Build your loadouts and customise every gun in the Gunsmith."));
		Action(TEXT("SETTINGS"), TEXT("Sensitivity, field of view, name and volume."));
		Action(TEXT("QUIT"));
		break;
	case EZSMenuScreen::Play:
	{
		const FZSMatchSettings& M = GI->Match;
		Value(TEXT("Mode"), ZS::ModeName(M.Mode), ZS::ModeBlurb(M.Mode));
		Value(TEXT("Map Size"), ZS::MapSizeName(M.MapSize), FString::Printf(TEXT("About %d m across, randomly generated every match."), FMath::RoundToInt(ZS::MapSizeUU(M.MapSize) / 100.f)));
		Value(TEXT("Map Seed"), M.Seed == 0 ? TEXT("Random") : FString::FromInt(M.Seed), TEXT("Same seed = same map. [R] rolls a new one, 0 = surprise me."));
		Value(TEXT("Players"), FString::FromInt(M.LobbySize), TEXT("Empty slots are filled with bots."));
		Value(TEXT("Bot Skill"), ZS::DifficultyName(M.BotDifficulty));
		Value(TEXT("Match"), M.bOnline ? TEXT("Online Quickplay") : TEXT("Offline"),
			M.bOnline ? TEXT("Joins the lobby with the lowest ping, or hosts one. Best connection hosts.") : TEXT("Play locally against bots."));
		Action(TEXT("START MATCH"));
		Action(TEXT("BACK"));
		break;
	}
	case EZSMenuScreen::Searching:
		Action(TEXT("CANCEL"));
		break;
	case EZSMenuScreen::Classes:
		for (int32 Index = 0; Index < GI->Loadouts.Num(); ++Index)
		{
			const FZSLoadout& L = GI->Loadouts[Index];
			const FZSWeaponDef* P = ZSWeaponDB::FindWeapon(L.Primary.WeaponId);
			const FZSWeaponDef* Sd = ZSWeaponDB::FindWeapon(L.Secondary.WeaponId);
			FZSMenuRow Row;
			Row.Label = L.Name + (Index == GI->SelectedClass ? TEXT("  *") : TEXT(""));
			Row.Value = FString::Printf(TEXT("%s / %s"), P ? *P->Name : TEXT("?"), Sd ? *Sd->Name : TEXT("?"));
			Row.bAction = true;
			Row.Hint = Index == GI->SelectedClass ? TEXT("Active class (* ). You can switch mid-match from the pause menu.") : TEXT("");
			Rows.Add(Row);
		}
		Action(TEXT("BACK"));
		break;
	case EZSMenuScreen::ClassEdit:
	{
		if (!GI->Loadouts.IsValidIndex(EditClass))
		{
			break;
		}
		const FZSLoadout& L = GI->Loadouts[EditClass];
		const FZSWeaponDef* P = ZSWeaponDB::FindWeapon(L.Primary.WeaponId);
		const FZSWeaponDef* Sd = ZSWeaponDB::FindWeapon(L.Secondary.WeaponId);
		Value(TEXT("Name"), L.Name);
		Value(TEXT("Primary"), P ? FString::Printf(TEXT("%s (%s)"), *P->Name, *ZSWeaponDB::ClassName(P->Class)) : TEXT("?"), P ? P->Blurb : FString());
		Action(TEXT("GUNSMITH: PRIMARY"), FString::Printf(TEXT("%d / %d attachments"), L.Primary.NumAttachments(), ZS_MAX_ATTACHMENTS));
		Value(TEXT("Secondary"), Sd ? *Sd->Name : TEXT("?"), Sd ? Sd->Blurb : FString());
		Action(TEXT("GUNSMITH: SECONDARY"), FString::Printf(TEXT("%d / %d attachments"), L.Secondary.NumAttachments(), ZS_MAX_ATTACHMENTS));
		for (int32 Tier = 0; Tier < ZS_NUM_PERK_TIERS; ++Tier)
		{
			const EZSPerk Perk = ZS::PerkAt(Tier, L.GetPerkChoice(Tier));
			Value(FString::Printf(TEXT("Perk %d"), Tier + 1), ZS::PerkName(Perk), ZS::PerkBlurb(Perk));
		}
		Action(EditClass == GI->SelectedClass ? TEXT("ACTIVE CLASS") : TEXT("EQUIP THIS CLASS"));
		Action(TEXT("BACK"));
		break;
	}
	case EZSMenuScreen::Gunsmith:
	{
		const FZSWeaponBuild* Build = GetEditedBuild();
		const FZSWeaponDef* Def = Build ? ZSWeaponDB::FindWeapon(Build->WeaponId) : nullptr;
		if (!Build || !Def)
		{
			break;
		}
		Value(TEXT("Weapon"), Def->Name, Def->Blurb);
		for (int32 Slot = 0; Slot < ZS_NUM_SLOTS; ++Slot)
		{
			const FName Id = Build->GetAttachment(static_cast<EZSSlot>(Slot));
			const FZSAttachmentDef* Att = ZSWeaponDB::FindAttachment(Id);
			const int32 Options = ZSWeaponDB::CompatibleAttachments(*Def, static_cast<EZSSlot>(Slot)).Num();
			Value(ZSWeaponDB::SlotName(static_cast<EZSSlot>(Slot)), Att ? Att->Name : (Options > 0 ? TEXT("-") : TEXT("n/a")), Att ? ZSWeaponDB::DescribeMods(*Att) : FString());
		}
		Value(TEXT("Camo"), ZSWeaponDB::Camo(Build->Camo).Name);
		Action(TEXT("DONE"), FString::Printf(TEXT("%d / %d attachments equipped"), Build->NumAttachments(), ZS_MAX_ATTACHMENTS));
		break;
	}
	case EZSMenuScreen::Settings:
	{
		const FZSUserSettings& U = GI->User;
		const IConsoleVariable* Vol = VolumeVar();
		Value(TEXT("Name"), U.PlayerName);
		Value(TEXT("Mouse Sensitivity"), FString::Printf(TEXT("%.2f"), U.MouseSensitivity));
		Value(TEXT("ADS Sensitivity"), FString::Printf(TEXT("%.2f"), U.AdsSensitivity), TEXT("Multiplier while aiming down sights (scaled by optic zoom)."));
		Value(TEXT("Stick Sensitivity"), FString::Printf(TEXT("%.2f"), U.StickSensitivity));
		Value(TEXT("Field of View"), FString::Printf(TEXT("%d"), FMath::RoundToInt(U.FieldOfView)));
		Value(TEXT("Invert Look"), OnOff(U.bInvertY));
		Value(TEXT("Volume"), FString::Printf(TEXT("%d%%"), FMath::RoundToInt((Vol ? Vol->GetFloat() : 0.8f) * 100.f)));
		Action(TEXT("BACK"));
		break;
	}
	}
	return Rows;
}

// ------------------------------------------------------------------------------- input

void AZSMenuPlayerController::OnUp()
{
	const int32 Count = BuildRows().Num();
	Cursor = Wrap(Cursor - 1, Count);
	ZSAudio::PlayUI(this, false);
	if (Screen == EZSMenuScreen::Classes || Screen == EZSMenuScreen::ClassEdit)
	{
		RefreshPreview();
	}
}

void AZSMenuPlayerController::OnDown()
{
	const int32 Count = BuildRows().Num();
	Cursor = Wrap(Cursor + 1, Count);
	ZSAudio::PlayUI(this, false);
	if (Screen == EZSMenuScreen::Classes || Screen == EZSMenuScreen::ClassEdit)
	{
		RefreshPreview();
	}
}

void AZSMenuPlayerController::CycleAttachment(EZSSlot Slot, int32 Delta)
{
	FZSWeaponBuild* Build = GetEditedBuildMutable();
	const FZSWeaponDef* Def = Build ? ZSWeaponDB::FindWeapon(Build->WeaponId) : nullptr;
	if (!Build || !Def)
	{
		return;
	}
	TArray<FName> Options;
	Options.Add(NAME_None);
	for (const FZSAttachmentDef* Att : ZSWeaponDB::CompatibleAttachments(*Def, Slot))
	{
		Options.Add(Att->Id);
	}
	if (Options.Num() <= 1)
	{
		ShowToast(TEXT("No attachments for this slot on this weapon"));
		return;
	}
	const FName Current = Build->GetAttachment(Slot);
	const int32 Index = FMath::Max(0, Options.IndexOfByKey(Current));
	const FName Next = Options[Wrap(Index + Delta, Options.Num())];
	if (Current == NAME_None && Next != NAME_None && Build->NumAttachments() >= ZS_MAX_ATTACHMENTS)
	{
		ShowToast(FString::Printf(TEXT("Max %d attachments - remove one first ([R])"), ZS_MAX_ATTACHMENTS));
		ZSAudio::PlayDryFire(this);
		return;
	}
	Build->SetAttachment(Slot, Next);
}

void AZSMenuPlayerController::Adjust(int32 Delta)
{
	UZSGameInstance* GI = GetGI();
	if (!GI)
	{
		return;
	}
	ZSAudio::PlayUI(this, false);
	switch (Screen)
	{
	case EZSMenuScreen::Play:
	{
		FZSMatchSettings& M = GI->Match;
		switch (Cursor)
		{
		case 0:
			M.Mode = static_cast<EZSMode>(Wrap(static_cast<int32>(M.Mode) + Delta, ZS_NUM_MODES));
			M.LobbySize = ZS::DefaultLobbySize(M.Mode);
			break;
		case 1: M.MapSize = static_cast<EZSMapSize>(Wrap(static_cast<int32>(M.MapSize) + Delta, 3)); break;
		case 2: M.Seed = FMath::Clamp(M.Seed + Delta, 0, 999999); break;
		case 3:
		{
			const int32 Step = M.Mode == EZSMode::Duos ? 2 : 1;
			M.LobbySize = FMath::Clamp(M.LobbySize + Delta * Step, M.Mode == EZSMode::Duos ? 4 : 2, 24);
			break;
		}
		case 4: M.BotDifficulty = Wrap(M.BotDifficulty + Delta, 3); break;
		case 5: M.bOnline = !M.bOnline; break;
		default: break;
		}
		break;
	}
	case EZSMenuScreen::ClassEdit:
	{
		if (!GI->Loadouts.IsValidIndex(EditClass))
		{
			break;
		}
		FZSLoadout& L = GI->Loadouts[EditClass];
		if (Cursor == 0)
		{
			int32 Index = 0;
			for (int32 N = 0; N < NumClassNames; ++N)
			{
				if (L.Name == ClassNames[N]) { Index = N; break; }
			}
			L.Name = ClassNames[Wrap(Index + Delta, NumClassNames)];
		}
		else if (Cursor == 1 || Cursor == 3)
		{
			const bool bSecondary = Cursor == 3;
			FZSWeaponBuild& Build = bSecondary ? L.Secondary : L.Primary;
			const TArray<const FZSWeaponDef*> Options = ZSWeaponDB::WeaponsFor(bSecondary);
			int32 Index = Options.IndexOfByPredicate([&](const FZSWeaponDef* D) { return D->Id == Build.WeaponId; });
			const FZSWeaponDef* Next = Options.Num() > 0 ? Options[Wrap(Index + Delta, Options.Num())] : nullptr;
			if (Next)
			{
				FZSWeaponBuild NewBuild;
				NewBuild.WeaponId = Next->Id;
				NewBuild.Camo = Build.Camo;
				for (const FName& Default : Next->DefaultAttachments)
				{
					if (const FZSAttachmentDef* Att = ZSWeaponDB::FindAttachment(Default))
					{
						NewBuild.SetAttachment(Att->Slot, Att->Id);
					}
				}
				Build = ZSWeaponDB::Sanitize(NewBuild, bSecondary);
			}
		}
		else if (Cursor >= 5 && Cursor < 5 + ZS_NUM_PERK_TIERS)
		{
			const int32 Tier = Cursor - 5;
			L.SetPerkChoice(Tier, static_cast<uint8>(Wrap(L.GetPerkChoice(Tier) + Delta, ZS_PERKS_PER_TIER)));
		}
		RefreshPreview();
		break;
	}
	case EZSMenuScreen::Gunsmith:
	{
		FZSWeaponBuild* Build = GetEditedBuildMutable();
		if (!Build)
		{
			break;
		}
		if (Cursor == 0)
		{
			const TArray<const FZSWeaponDef*> Options = ZSWeaponDB::WeaponsFor(bEditSecondary);
			const int32 Index = Options.IndexOfByPredicate([&](const FZSWeaponDef* D) { return D->Id == Build->WeaponId; });
			if (Options.Num() > 0)
			{
				// Keep the attachments that still fit the new gun.
				FZSWeaponBuild NewBuild = *Build;
				NewBuild.WeaponId = Options[Wrap(Index + Delta, Options.Num())]->Id;
				*Build = ZSWeaponDB::Sanitize(NewBuild, bEditSecondary);
			}
		}
		else if (Cursor <= ZS_NUM_SLOTS)
		{
			CycleAttachment(static_cast<EZSSlot>(Cursor - 1), Delta);
		}
		else if (Cursor == ZS_NUM_SLOTS + 1)
		{
			Build->Camo = static_cast<uint8>(Wrap(Build->Camo + Delta, ZSWeaponDB::Camos().Num()));
		}
		RefreshPreview();
		break;
	}
	case EZSMenuScreen::Settings:
	{
		FZSUserSettings& U = GI->User;
		switch (Cursor)
		{
		case 0:
		{
			int32 Index = 0;
			for (int32 N = 0; N < NumPlayerNames; ++N)
			{
				if (U.PlayerName.StartsWith(PlayerNames[N])) { Index = N; }
			}
			U.PlayerName = FString(PlayerNames[Wrap(Index + Delta, NumPlayerNames)]) + FString::FromInt(FMath::RandRange(10, 99));
			break;
		}
		case 1: U.MouseSensitivity = FMath::Clamp(U.MouseSensitivity + Delta * 0.05f, 0.05f, 5.f); break;
		case 2: U.AdsSensitivity = FMath::Clamp(U.AdsSensitivity + Delta * 0.05f, 0.2f, 2.f); break;
		case 3: U.StickSensitivity = FMath::Clamp(U.StickSensitivity + Delta * 0.1f, 0.2f, 3.f); break;
		case 4: U.FieldOfView = FMath::Clamp(U.FieldOfView + Delta * 1.f, 70.f, 120.f); break;
		case 5: U.bInvertY = !U.bInvertY; break;
		case 6:
			if (IConsoleVariable* Vol = VolumeVar())
			{
				Vol->Set(FMath::Clamp(Vol->GetFloat() + Delta * 0.1f, 0.f, 1.f), ECVF_SetByCode);
			}
			break;
		default: break;
		}
		break;
	}
	default:
		break;
	}
}

void AZSMenuPlayerController::OnAlt()
{
	UZSGameInstance* GI = GetGI();
	if (!GI)
	{
		return;
	}
	if (Screen == EZSMenuScreen::Play && Cursor == 2)
	{
		GI->Match.Seed = FMath::RandRange(1, 999999);
	}
	else if (Screen == EZSMenuScreen::Gunsmith && Cursor >= 1 && Cursor <= ZS_NUM_SLOTS)
	{
		if (FZSWeaponBuild* Build = GetEditedBuildMutable())
		{
			Build->SetAttachment(static_cast<EZSSlot>(Cursor - 1), NAME_None);
			RefreshPreview();
		}
	}
	else if (Screen == EZSMenuScreen::Settings && Cursor == 0)
	{
		GI->User.PlayerName = FString(PlayerNames[FMath::RandRange(0, NumPlayerNames - 1)]) + FString::FromInt(FMath::RandRange(100, 999));
	}
	ZSAudio::PlayUI(this, false);
}

void AZSMenuPlayerController::OnConfirm()
{
	UZSGameInstance* GI = GetGI();
	if (!GI)
	{
		return;
	}
	ZSAudio::PlayUI(this, true);
	switch (Screen)
	{
	case EZSMenuScreen::Main:
		switch (Cursor)
		{
		case 0: GoTo(EZSMenuScreen::Play); break;
		case 1: GoTo(EZSMenuScreen::Classes, GI->SelectedClass); break;
		case 2: GoTo(EZSMenuScreen::Settings); break;
		default: UKismetSystemLibrary::QuitGame(this, this, EQuitPreference::Quit, false); break;
		}
		break;
	case EZSMenuScreen::Play:
		if (Cursor == 6)
		{
			if (GI->Match.bOnline)
			{
				GoTo(EZSMenuScreen::Searching);
				GI->StartOnlineMatch();
			}
			else
			{
				GI->StartLocalMatch();
			}
		}
		else if (Cursor == 7)
		{
			GI->Save();
			GoTo(EZSMenuScreen::Main);
		}
		else
		{
			Adjust(1);
		}
		break;
	case EZSMenuScreen::Searching:
		if (UZSSessionSubsystem* Sessions = GI->GetSubsystem<UZSSessionSubsystem>())
		{
			Sessions->CancelSearch();
		}
		GoTo(EZSMenuScreen::Play, 6);
		break;
	case EZSMenuScreen::Classes:
		if (Cursor < GI->Loadouts.Num())
		{
			EditClass = Cursor;
			GoTo(EZSMenuScreen::ClassEdit);
		}
		else
		{
			GoTo(EZSMenuScreen::Main, 1);
		}
		break;
	case EZSMenuScreen::ClassEdit:
		switch (Cursor)
		{
		case 2: bEditSecondary = false; GoTo(EZSMenuScreen::Gunsmith); break;
		case 4: bEditSecondary = true; GoTo(EZSMenuScreen::Gunsmith); break;
		case 5 + ZS_NUM_PERK_TIERS:
			GI->SelectedClass = EditClass;
			GI->Save();
			ShowToast(TEXT("Class equipped"));
			break;
		case 6 + ZS_NUM_PERK_TIERS: GI->Save(); GoTo(EZSMenuScreen::Classes, EditClass); break;
		default: Adjust(1); break;
		}
		break;
	case EZSMenuScreen::Gunsmith:
		if (Cursor == ZS_NUM_SLOTS + 2)
		{
			OnBack();
		}
		else
		{
			Adjust(1);
		}
		break;
	case EZSMenuScreen::Settings:
		if (Cursor == 7)
		{
			OnBack();
		}
		else
		{
			Adjust(1);
		}
		break;
	}
}

void AZSMenuPlayerController::OnBack()
{
	UZSGameInstance* GI = GetGI();
	ZSAudio::PlayUI(this, false);
	switch (Screen)
	{
	case EZSMenuScreen::Play:
		if (GI) GI->Save();
		GoTo(EZSMenuScreen::Main, 0);
		break;
	case EZSMenuScreen::Searching:
		if (UZSSessionSubsystem* Sessions = GI ? GI->GetSubsystem<UZSSessionSubsystem>() : nullptr)
		{
			Sessions->CancelSearch();
		}
		GoTo(EZSMenuScreen::Play, 6);
		break;
	case EZSMenuScreen::Classes:
		GoTo(EZSMenuScreen::Main, 1);
		break;
	case EZSMenuScreen::ClassEdit:
		if (GI) GI->Save();
		GoTo(EZSMenuScreen::Classes, EditClass);
		break;
	case EZSMenuScreen::Gunsmith:
		if (GI) GI->Save();
		GoTo(EZSMenuScreen::ClassEdit, bEditSecondary ? 4 : 2);
		break;
	case EZSMenuScreen::Settings:
		if (GI) GI->Save();
		GoTo(EZSMenuScreen::Main, 2);
		break;
	default:
		break;
	}
}
