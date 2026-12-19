#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameState.h"
#include "Core/ZSTypes.h"
#include "ZSGameState.generated.h"

class AZSPlayerState;

UENUM()
enum class EZSRoundPhase : uint8
{
	None,
	Prep,      // frozen at spawn
	Live,
	Planted,
	RoundOver
};

/** A big centre-screen message, kept locally per client. */
struct FZSAnnouncement
{
	EZSAnnounce Type = EZSAnnounce::Message;
	int32 Team = ZS_NO_TEAM;
	FString Text;
	float LocalTime = 0.f;
};

UCLASS()
class AZSGameState : public AGameState
{
	GENERATED_BODY()

public:
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void BeginPlay() override;

	UPROPERTY(Replicated)
	EZSMode Mode = EZSMode::TDM;

	/** 0 for free-for-all. */
	UPROPERTY(Replicated)
	int32 NumTeams = 2;

	UPROPERTY(Replicated)
	TArray<int32> TeamScores;

	UPROPERTY(Replicated)
	int32 ScoreLimit = 75;

	UPROPERTY(Replicated)
	int32 TimeRemaining = 600;

	/** -2 = match running, -1 = draw, otherwise the winning team (team modes). */
	UPROPERTY(Replicated)
	int32 WinningTeam = -2;

	UPROPERTY(Replicated)
	TObjectPtr<APlayerState> WinningPlayer;

	UPROPERTY(Replicated)
	FString HostName;

	/** Per team: server world time its UAV runs out. */
	UPROPERTY(Replicated)
	TArray<float> TeamUAVEnd;

	UPROPERTY(Replicated)
	int32 LobbySize = 12;

	UPROPERTY(Replicated)
	int32 BotDifficulty = 1;

	// Host migration -----------------------------------------------------
	/** Id of this match, so the players can find each other again on a new host. */
	UPROPERTY(Replicated)
	FString MigrationId;

	/** Migration key of the player hosting right now. */
	UPROPERTY(Replicated)
	FString HostKey;

	/** Who takes over if the host goes away, best connection first. */
	UPROPERTY(Replicated)
	TArray<FString> Successors;

	/** True on a new host while play is paused for everyone to reconnect. */
	UPROPERTY(Replicated)
	bool bHostMigrating = false;

	UPROPERTY(Replicated)
	int32 MigrationExpected = 0;

	UPROPERTY(Replicated)
	int32 MigrationArrived = 0;

	/** Server world time when play resumes (0 while still waiting). */
	UPROPERTY(Replicated)
	float MigrationResumeTime = 0.f;

	/** The pause at the start is a party gathering on its elected host, not a migration. */
	UPROPERTY(Replicated)
	bool bPartyStart = false;

	/** A private party match: carried over if the host migrates, hidden from quickplay. */
	UPROPERTY(Replicated)
	bool bPrivateMatch = false;

	/** The host is quitting on purpose: start migrating right away instead of timing out. */
	UFUNCTION(NetMulticast, Reliable)
	void MulticastHostLeaving();

	// Search & Destroy ---------------------------------------------------
	UPROPERTY(Replicated)
	EZSRoundPhase RoundPhase = EZSRoundPhase::None;

	UPROPERTY(Replicated)
	int32 Round = 0;

	UPROPERTY(Replicated)
	int32 AttackingTeam = 0;

	/** Server world time when the current phase ends (round timer / bomb fuse). */
	UPROPERTY(Replicated)
	float PhaseEndTime = 0.f;

	// Local, client side --------------------------------------------------
	TArray<FZSKillFeedEntry> KillFeed;
	TArray<FZSAnnouncement> Announcements;

	UFUNCTION(NetMulticast, Reliable)
	void MulticastKillFeed(const FZSKillFeedEntry& Entry);

	UFUNCTION(NetMulticast, Reliable)
	void MulticastAnnounce(EZSAnnounce Type, int32 Team, const FString& Text);

	// Helpers -----------------------------------------------------------
	bool IsTeamMode() const { return NumTeams > 0; }
	int32 GetTeamScore(int32 Team) const { return TeamScores.IsValidIndex(Team) ? TeamScores[Team] : 0; }
	bool IsMatchOver() const { return WinningTeam != -2 || WinningPlayer != nullptr || HasMatchEnded(); }
	/** True while players must not move or shoot (pre-round freeze, after the match). */
	bool IsGameplayFrozen() const;
	float GetPhaseSecondsLeft() const;
	TArray<AZSPlayerState*> GetTeamPlayers(int32 Team) const;
	TArray<AZSPlayerState*> GetSortedPlayers() const;
	bool AreEnemies(const APlayerState* A, const APlayerState* B) const;
	/** Does this viewer have a UAV up (their team's, or their own in free-for-all)? */
	bool HasUAV(const APlayerState* Viewer) const;

private:
	/** Clients: copy the match into the game instance, ready for a host migration. */
	void CaptureMigrationSnapshot();

	FTimerHandle SnapshotTimer;
};
