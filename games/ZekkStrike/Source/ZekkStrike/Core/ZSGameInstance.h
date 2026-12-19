#pragma once

#include "CoreMinimal.h"
#include "Engine/GameInstance.h"
#include "Engine/EngineBaseTypes.h"
#include "GameFramework/SaveGame.h"
#include "Core/ZSTypes.h"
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

private:
	void HandleNetworkFailure(UWorld* World, UNetDriver* NetDriver, ENetworkFailure::Type FailureType, const FString& ErrorString);
	void HandleTravelFailure(UWorld* World, ETravelFailure::Type FailureType, const FString& ErrorString);

public:
	static constexpr const TCHAR* SaveSlot = TEXT("ZekkStrike");
	static constexpr const TCHAR* MatchMap = TEXT("/Engine/Maps/Entry");
};
