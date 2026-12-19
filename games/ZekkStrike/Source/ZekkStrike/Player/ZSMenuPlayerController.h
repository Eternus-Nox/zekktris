#pragma once

#include "CoreMinimal.h"
#include "GameFramework/PlayerController.h"
#include "Core/ZSTypes.h"
#include "Online/ZSMigration.h"
#include "ZSMenuPlayerController.generated.h"

class UZSInputSet;
class AZSMenuStage;
class UZSGameInstance;
class AZSPartyState;
class AZSPartyPlayerState;

enum class EZSMenuScreen : uint8
{
	Main,
	Play,
	Searching,
	Classes,
	ClassEdit,
	Gunsmith,
	Settings,
	/** Inside a party lobby. */
	Party,
	/** Create / find / rejoin a party. */
	PartyBrowse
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

	// ---- Party ------------------------------------------------------------------------
	/** Non-null while we are in a party lobby. */
	AZSPartyState* GetPartyState() const;
	AZSPartyPlayerState* GetPartyMember() const;
	bool IsPartyLeader() const;

	UFUNCTION(Server, Reliable)
	void ServerPartyHello(const FString& Name, int32 ProbePort);

	UFUNCTION(Server, Reliable)
	void ServerPartyReady(bool bReady);

	UFUNCTION(Server, Reliable)
	void ServerPartySettings(const FZSMatchSettings& Settings, bool bPrivate);

	UFUNCTION(Server, Reliable)
	void ServerPartyStart();

	UFUNCTION(Server, Reliable)
	void ServerPartyPings(int32 Round, const TArray<FString>& Keys, const TArray<float>& Ms);

	/** The party elected a host: go and play (Snapshot.LocalKey is ours). */
	UFUNCTION(Client, Reliable)
	void ClientPartyLaunch(const FZSMigrationSnapshot& Snapshot);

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

	/** Mode / size / seed / players / bot skill, shared by the Play and Party screens. */
	void AdjustMatchSetting(int32 Which, int32 Delta);
	void TickParty();
	void PushPartySettings();
	void ConfirmPartyBrowse();
	void ShowSearching(EZSMenuScreen BackTo, int32 BackCursor);

	bool bPartyHelloSent = false;
	int32 LastProbeRound = 0;
	double ProbeReportAt = 0.0;
	TArray<FString> ProbeKeys;
	TArray<FString> ProbeAddresses;

	/** Where cancelling the Searching screen goes. */
	EZSMenuScreen SearchBackScreen = EZSMenuScreen::Play;
	int32 SearchBackCursor = 6;

	UPROPERTY()
	TObjectPtr<UZSInputSet> InputSet;

	UPROPERTY()
	TObjectPtr<AZSMenuStage> Stage;
};
