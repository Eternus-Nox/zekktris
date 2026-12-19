#pragma once

#include "CoreMinimal.h"
#include "Subsystems/GameInstanceSubsystem.h"
#include "Engine/EngineTypes.h"
#include "Interfaces/OnlineSessionInterface.h"
#include "Core/ZSTypes.h"
#include "Online/ZSMigration.h"
#include "ZSSessionSubsystem.generated.h"

class FOnlineSessionSearch;

/**
 * Peer-hosted matchmaking, Call of Duty style: there are no dedicated servers, one of the
 * players hosts (a listen server) and everyone else connects to them.
 *
 * Quickplay searches for lobbies of the chosen mode, ranks them by ping and joins the one
 * with the best connection. If no lobby is close enough (or none exists), this player
 * becomes the host and others will find them. Net effect: players always end up on the
 * host with the lowest ping available.
 *
 * Host migration: when the host leaves mid-match, the match moves to another player's PC.
 * The host keeps a ranked successor list (best connection first) replicated to everyone;
 * successor #0 re-hosts the same map, mode, scores and clock straight away, everyone else
 * looks for the session tagged with the match's migration id and rejoins it. If #0 never
 * shows up, #1 takes over after a short wait, and so on.
 *
 * Works with OnlineSubsystemNull (LAN) out of the box and with Steam once enabled.
 */
UCLASS()
class UZSSessionSubsystem : public UGameInstanceSubsystem
{
	GENERATED_BODY()

public:
	virtual void Deinitialize() override;

	void QuickPlay(const FZSMatchSettings& Settings);
	void HostSession(const FZSMatchSettings& Settings);
	void CancelSearch();
	void LeaveSession();

	/** Move the match in the snapshot to its next host: become it, or find and join it. */
	void BeginMigration(const FZSMigrationSnapshot& Snapshot);
	bool IsMigrating() const { return bMigrating; }

	bool IsBusy() const;
	bool HasFailed() const { return State == EState::Failed; }
	FString GetStatusText() const { return Status; }

	/**
	 * Host election for a pre-formed party: given each member's measured ping to every
	 * other member (PingMatrix[i][j] = ms from i to j), returns the index of the member
	 * whose connection is best for the group (lowest worst-case ping, then lowest average).
	 */
	static int32 ElectHost(const TArray<TArray<float>>& PingMatrix);

	/** Lobbies slower than this are skipped in favour of hosting our own. */
	static constexpr int32 MaxJoinPingMs = 150;
	static constexpr int32 SessionVersion = 1;

	/** Successor #N waits this long (plus N times the step) before hosting itself. */
	static constexpr double MigrationFirstWait = 5.0;
	static constexpr double MigrationStepWait = 7.0;
	static constexpr double MigrationGiveUp = 75.0;

private:
	enum class EState : uint8
	{
		Idle,
		Destroying,
		Searching,
		Joining,
		Creating,
		InSession,
		Failed
	};

	IOnlineSessionPtr GetSessions() const;
	bool IsLan() const;
	void StartSearch();
	void ClearDelegates();
	void Fail(const FString& Reason);

	void OnDestroyComplete(FName SessionName, bool bWasSuccessful);
	void OnFindComplete(bool bWasSuccessful);
	void OnJoinComplete(FName SessionName, EOnJoinSessionCompleteResult::Type Result);
	void OnCreateComplete(FName SessionName, bool bWasSuccessful);

	void MigrationStep();
	void StartMigrationSearch();
	void OnMigrationFindComplete(bool bWasSuccessful);
	void RetryMigrationSoon();
	void EndMigration();

	EState State = EState::Idle;
	FString Status;
	FZSMatchSettings Pending;
	bool bHostAfterDestroy = false;
	TSharedPtr<FOnlineSessionSearch> Search;

	bool bMigrating = false;
	FZSMigrationSnapshot MigrationSnap;
	double MigrationStart = 0.0;
	double MigrationHostAt = 0.0;
	FTimerHandle MigrationTimer;

	FDelegateHandle DestroyHandle;
	FDelegateHandle FindHandle;
	FDelegateHandle JoinHandle;
	FDelegateHandle CreateHandle;
};
