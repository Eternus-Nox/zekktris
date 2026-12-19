#pragma once

#include "CoreMinimal.h"
#include "Engine/GameInstance.h"
#include "Engine/EngineBaseTypes.h"
#include "GameFramework/SaveGame.h"
#include "Core/ZSTypes.h"
#include "Online/ZSMigration.h"
#include "ZSGameInstance.generated.h"

UCLASS()
class UZSSaveGame : public USaveGame
{
	GENERATED_BODY()

public:
	UPROPERTY()
	TArray<FZSLoadout> Loadouts;

	UPROPERTY()
	int32 SelectedClass = 0;

	UPROPERTY()
	FZSMatchSettings Match;

	UPROPERTY()
	FZSUserSettings User;
};

/** Holds everything that survives level changes: classes, settings, the next match. */
UCLASS()
class UZSGameInstance : public UGameInstance
{
	GENERATED_BODY()

public:
	virtual void Init() override;

	void Save();
	void Load();

	UPROPERTY()
	TArray<FZSLoadout> Loadouts;

	UPROPERTY()
	int32 SelectedClass = 0;

	UPROPERTY()
	FZSMatchSettings Match;

	UPROPERTY()
	FZSUserSettings User;

	const FZSLoadout& GetActiveLoadout() const;

	/** Offline / local host: opens the generated map with the chosen settings. */
	void StartLocalMatch();

	/** Online: find the lowest-ping host for this mode, or become the host. */
	void StartOnlineMatch();

	/** URL options for a match (game alias, seed, size, lobby, difficulty). */
	static FString BuildMatchOptions(const FZSMatchSettings& Settings, int32 Seed);

	void ReturnToMenu();

	/** Shown once by the menu (e.g. "The host left the match"). */
	FString PendingMenuMessage;

	// ---- Host migration ---------------------------------------------------------------
	/** Latest copy of the online match we are in (clients refresh it every second). */
	UPROPERTY()
	FZSMigrationSnapshot Migration;

	/** Set when the host vanished mid-match; the menu picks it up and runs the migration. */
	bool bMigrationPending = false;

	/**
	 * The host is gone: if we have a recent snapshot of the match, go to the menu and
	 * move the match to the next-best player's PC. Otherwise just return to the menu.
	 * bTravel = false when the engine is already sending us to the menu.
	 */
	void BeginHostMigration(const FString& Reason, bool bTravel = true);

	/** A snapshot is usable for this long after the last refresh. */
	static constexpr double MigrationSnapshotMaxAge = 20.0;

	// ---- Party ------------------------------------------------------------------------
	/** The party we belong to ("" = none). Kept through matches so the party re-forms after. */
	FString PartyCode;
	bool bPartyLeader = false;
	/** Leader's choice: private party match, or public with strangers filling the gaps. */
	bool bPartyPrivate = true;
	/** Back in the menu after a party match: re-open (leader) or rejoin (member) the lobby. */
	bool bReformParty = false;

	/** Open a party lobby on this PC with us as leader. */
	void CreateParty();
	/** Leave (or, as leader, close) the party and go back to the solo menu. */
	void LeaveParty();
	/** The party lobby picked a host: leave the lobby and start/join the match through the migration path. */
	void LaunchFromParty(const FZSMigrationSnapshot& Snapshot);

private:
	void HandleNetworkFailure(UWorld* World, UNetDriver* NetDriver, ENetworkFailure::Type FailureType, const FString& ErrorString);
	void HandleTravelFailure(UWorld* World, ETravelFailure::Type FailureType, const FString& ErrorString);

public:
	static constexpr const TCHAR* SaveSlot = TEXT("ZekkStrike");
	static constexpr const TCHAR* MatchMap = TEXT("/Engine/Maps/Entry");
};
