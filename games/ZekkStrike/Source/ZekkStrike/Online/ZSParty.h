#pragma once

#include "CoreMinimal.h"
#include "Game/ZSMenuGameMode.h"
#include "GameFramework/GameStateBase.h"
#include "GameFramework/PlayerState.h"
#include "Core/ZSTypes.h"
#include "Online/ZSMigration.h"
#include "ZSParty.generated.h"

UENUM()
enum class EZSPartyPhase : uint8
{
	Lobby,
	/** Members are measuring their ping to each other. */
	Probing,
	/** Host elected, everyone is on their way to the match. */
	Launching
};

/** One member of the party lobby. */
UCLASS()
class AZSPartyPlayerState : public APlayerState
{
	GENERATED_BODY()

public:
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	UPROPERTY(Replicated)
	bool bLeader = false;

	UPROPERTY(Replicated)
	bool bReady = false;

	/** The key the match will know this player by (same as AZSPlayerState::GetMigrationKey). */
	UPROPERTY(Replicated)
	FString MemberKey;

	/** "ip:port" of this member's ping probe as the leader sees it ("" = unknown). */
	UPROPERTY(Replicated)
	FString ProbeAddress;

	/** Server only: what this member measured to the others (member key -> ms). */
	TMap<FString, float> MeasuredPings;
};

/** The party lobby: who is in it and what the leader has picked. */
UCLASS()
class AZSPartyState : public AGameStateBase
{
	GENERATED_BODY()

public:
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	UPROPERTY(Replicated)
	FString PartyCode;

	UPROPERTY(Replicated)
	FZSMatchSettings Settings;

	/** Private: only the party (and bots). Public: strangers from quickplay fill the gaps. */
	UPROPERTY(Replicated)
	bool bPrivateMatch = true;

	UPROPERTY(Replicated)
	EZSPartyPhase Phase = EZSPartyPhase::Lobby;

	/** Bumped every time the leader presses start, so members know to probe again. */
	UPROPERTY(Replicated)
	int32 ProbeRound = 0;

	UPROPERTY(Replicated)
	FString StatusText;

	/** Leader first, then in join order (same order on every machine). */
	TArray<AZSPartyPlayerState*> GetMembers() const;
	AZSPartyPlayerState* GetLeader() const;
	/** Names of the members (not the leader) who have not readied up. */
	TArray<FString> GetNotReady() const;
};

/**
 * The party lobby is a tiny listen server on the leader's PC (game=party). Members sit
 * in the normal front end, pick classes and ready up while the leader picks the mode.
 *
 * Start: every member pings every other member (UZSPingProbe), the leader adds its own
 * pings, and the member who gives the whole party the best connection is elected host.
 * Everyone then leaves the lobby and the match starts on the host's PC through the same
 * path host migration uses: the host opens it, the others find it by its id and join,
 * with the party's teams already decided.
 */
UCLASS()
class AZSPartyGameMode : public AZSMenuGameMode
{
	GENERATED_BODY()

public:
	AZSPartyGameMode();

	virtual void InitGame(const FString& MapName, const FString& Options, FString& ErrorMessage) override;
	virtual void PreLogin(const FString& Options, const FString& Address, const FUniqueNetIdRepl& UniqueId, FString& ErrorMessage) override;
	virtual void PostLogin(APlayerController* NewPlayer) override;
	virtual void Tick(float DeltaSeconds) override;

	// Requests from the members' menu controllers (server side).
	void MemberHello(APlayerController* PC, const FString& Name, int32 ProbePort);
	void SetReady(APlayerController* PC, bool bReady);
	void SetSettings(APlayerController* PC, const FZSMatchSettings& Settings, bool bPrivate);
	void RequestStart(APlayerController* PC);
	void ReportPings(APlayerController* PC, int32 Round, const TArray<FString>& Keys, const TArray<float>& Ms);

	static constexpr int32 MaxPartySize = 8;
	/** How long members get to measure each other. */
	static constexpr float ProbeTime = 3.f;
	/** Ping used for a pair nobody could measure: never elect someone unreachable. */
	static constexpr float UnreachablePing = 999.f;

	static FString MakeCode();
	static FString KeyFor(const APlayerState* PS);

	/** Teams for the party: together if they fit on one team, otherwise split evenly. Duos pair up. */
	static TArray<int32> AssignTeams(EZSMode Mode, int32 LobbySize, int32 PartySize, FRandomStream& Rng);

private:
	AZSPartyState* GetPartyState() const;
	void FinishLaunch();

	float ProbeEnd = 0.f;
};
