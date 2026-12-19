#pragma once

#include "CoreMinimal.h"
#include "GameFramework/PlayerController.h"
#include "Core/ZSTypes.h"
#include "ZSMenuPlayerController.generated.h"

class UZSInputSet;
class AZSMenuStage;
class UZSGameInstance;

enum class EZSMenuScreen : uint8
{
	Main,
	Play,
	Searching,
	Classes,
	ClassEdit,
	Gunsmith,
	Settings
};

/** One line in a menu list. */
struct FZSMenuRow
{
	FString Label;
	FString Value;
	bool bAdjustable = false; // left/right changes it
	bool bAction = false;     // confirm does something
	FString Hint;
};

/**
 * Front-end controller: keyboard/gamepad navigation through Play, Create-a-Class,
 * the Gunsmith and Settings. All state lives here; ZSMenuHUD just draws it.
 */
UCLASS()
class AZSMenuPlayerController : public APlayerController
{
	GENERATED_BODY()

public:
	virtual void BeginPlay() override;
	virtual void SetupInputComponent() override;
	virtual void Tick(float DeltaSeconds) override;

	EZSMenuScreen Screen = EZSMenuScreen::Main;
	int32 Cursor = 0;
	int32 EditClass = 0;
	bool bEditSecondary = false;
	FString Toast;
	float ToastTime = -10.f;

	TArray<FZSMenuRow> BuildRows() const;
	FString GetTitle() const;
	FString GetFooter() const;
	UZSGameInstance* GetGI() const;
	const FZSWeaponBuild* GetEditedBuild() const;
	/** Attachment under the cursor in the Gunsmith, if any. */
	FName GetHoveredAttachment() const;

private:
	void OnUp();
	void OnDown();
	void OnLeft() { Adjust(-1); }
	void OnRight() { Adjust(1); }
	void OnConfirm();
	void OnBack();
	void OnAlt();
	void Adjust(int32 Delta);
	void GoTo(EZSMenuScreen NewScreen, int32 NewCursor = 0);
	void ShowToast(const FString& Message);
	void RefreshPreview();
	FZSWeaponBuild* GetEditedBuildMutable();
	void CycleAttachment(EZSSlot Slot, int32 Delta);

	UPROPERTY()
	TObjectPtr<UZSInputSet> InputSet;

	UPROPERTY()
	TObjectPtr<AZSMenuStage> Stage;
};
