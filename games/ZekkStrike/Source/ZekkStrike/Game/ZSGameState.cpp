#include "Game/ZSGameState.h"
#include "Player/ZSPlayerState.h"
#include "FX/ZSAudio.h"
#include "Net/UnrealNetwork.h"
#include "Engine/World.h"
#include "TimerManager.h"
#include "Core/ZSGameInstance.h"
#include "World/ZSMapGenerator.h"
#include "GameFramework/PlayerController.h"

void AZSGameState::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSGameState, Mode);
	DOREPLIFETIME(AZSGameState, NumTeams);
	DOREPLIFETIME(AZSGameState, TeamScores);
	DOREPLIFETIME(AZSGameState, ScoreLimit);
	DOREPLIFETIME(AZSGameState, TimeRemaining);
	DOREPLIFETIME(AZSGameState, WinningTeam);
	DOREPLIFETIME(AZSGameState, WinningPlayer);
	DOREPLIFETIME(AZSGameState, HostName);
	DOREPLIFETIME(AZSGameState, RoundPhase);
	DOREPLIFETIME(AZSGameState, Round);
	DOREPLIFETIME(AZSGameState, AttackingTeam);
	DOREPLIFETIME(AZSGameState, PhaseEndTime);
	DOREPLIFETIME(AZSGameState, TeamUAVEnd);
	DOREPLIFETIME(AZSGameState, LobbySize);
	DOREPLIFETIME(AZSGameState, BotDifficulty);
	DOREPLIFETIME(AZSGameState, MigrationId);
	DOREPLIFETIME(AZSGameState, HostKey);
	DOREPLIFETIME(AZSGameState, Successors);
	DOREPLIFETIME(AZSGameState, bHostMigrating);
	DOREPLIFETIME(AZSGameState, MigrationExpected);
	DOREPLIFETIME(AZSGameState, MigrationArrived);
	DOREPLIFETIME(AZSGameState, MigrationResumeTime);
	DOREPLIFETIME(AZSGameState, bPartyStart);
	DOREPLIFETIME(AZSGameState, bPrivateMatch);
}

void AZSGameState::BeginPlay()
{
	Super::BeginPlay();
	if (GetNetMode() == NM_Client)
	{
		GetWorldTimerManager().SetTimer(SnapshotTimer, this, &AZSGameState::CaptureMigrationSnapshot, 1.f, true, 2.f);
	}
}

void AZSGameState::CaptureMigrationSnapshot()
{
	UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	const AZSMapGenerator* Map = AZSMapGenerator::Find(this);
	const APlayerController* Local = GetWorld()->GetFirstPlayerController();
	const AZSPlayerState* LocalPS = Local ? Local->GetPlayerState<AZSPlayerState>() : nullptr;
	if (!GI || !Map || !LocalPS || MigrationId.IsEmpty())
	{
		return;
	}
	FZSMigrationSnapshot& Snap = GI->Migration;
	// A finished match is not worth saving: everyone goes back to the menu instead.
	Snap.bValid = !IsMatchOver();
	Snap.MigrationId = MigrationId;
	Snap.LocalKey = LocalPS->GetMigrationKey();
	Snap.Successors = Successors;
	Snap.Settings.Mode = Mode;
	Snap.Settings.MapSize = Map->GetParams().Size;
	Snap.Settings.LobbySize = LobbySize;
	Snap.Settings.BotDifficulty = BotDifficulty;
	Snap.Settings.bOnline = true;
	Snap.Seed = Map->GetParams().Seed;
	Snap.TimeRemaining = TimeRemaining;
	Snap.TeamScores = TeamScores;
	Snap.bPartyLaunch = false;
	Snap.bPrivate = bPrivateMatch;
	Snap.Round = Round;
	Snap.AttackingTeam = AttackingTeam;
	Snap.bRoundOver = RoundPhase == EZSRoundPhase::RoundOver;
	Snap.Players.Reset();
	for (APlayerState* PS : PlayerArray)
	{
		const AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS);
		if (ZPS && !ZPS->IsOnlyASpectator() && ZPS->GetMigrationKey() != HostKey)
		{
			Snap.Players.Add(ZPS->ToMigrationRecord());
		}
	}
	Snap.CaptureTime = FPlatformTime::Seconds();
}

void AZSGameState::MulticastHostLeaving_Implementation()
{
	if (HasAuthority())
	{
		return;
	}
	CaptureMigrationSnapshot();
	if (UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
	{
		GI->BeginHostMigration(TEXT("The host left the match"));
	}
}

void AZSGameState::MulticastKillFeed_Implementation(const FZSKillFeedEntry& Entry)
{
	FZSKillFeedEntry Local = Entry;
	Local.LocalTime = GetWorld()->GetTimeSeconds();
	KillFeed.Insert(Local, 0);
	if (KillFeed.Num() > 6)
	{
		KillFeed.SetNum(6);
	}
}

void AZSGameState::MulticastAnnounce_Implementation(EZSAnnounce Type, int32 Team, const FString& Text)
{
	FZSAnnouncement A;
	A.Type = Type;
	A.Team = Team;
	A.Text = Text;
	A.LocalTime = GetWorld()->GetTimeSeconds();
	Announcements.Add(A);
	if (Announcements.Num() > 4)
	{
		Announcements.RemoveAt(0);
	}
	if (Type != EZSAnnounce::Message)
	{
		ZSAudio::PlayAnnouncerTone(this, true);
	}
}

bool AZSGameState::HasUAV(const APlayerState* Viewer) const
{
	const AZSPlayerState* PS = Cast<AZSPlayerState>(Viewer);
	if (!PS)
	{
		return false;
	}
	const float Now = GetServerWorldTimeSeconds();
	if (PS->UAVEndTime > Now)
	{
		return true;
	}
	return IsTeamMode() && TeamUAVEnd.IsValidIndex(PS->Team) && TeamUAVEnd[PS->Team] > Now;
}

bool AZSGameState::IsGameplayFrozen() const
{
	if (HasMatchEnded() || WinningTeam != -2 || WinningPlayer != nullptr)
	{
		return true;
	}
	return bHostMigrating || RoundPhase == EZSRoundPhase::Prep;
}

float AZSGameState::GetPhaseSecondsLeft() const
{
	return FMath::Max(0.f, PhaseEndTime - GetServerWorldTimeSeconds());
}

TArray<AZSPlayerState*> AZSGameState::GetTeamPlayers(int32 Team) const
{
	TArray<AZSPlayerState*> Out;
	for (APlayerState* PS : PlayerArray)
	{
		AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS);
		if (ZPS && ZPS->Team == Team)
		{
			Out.Add(ZPS);
		}
	}
	return Out;
}

TArray<AZSPlayerState*> AZSGameState::GetSortedPlayers() const
{
	TArray<AZSPlayerState*> Out;
	for (APlayerState* PS : PlayerArray)
	{
		if (AZSPlayerState* ZPS = Cast<AZSPlayerState>(PS))
		{
			Out.Add(ZPS);
		}
	}
	Out.Sort([](const AZSPlayerState& A, const AZSPlayerState& B)
	{
		if (A.Team != B.Team)
		{
			return A.Team < B.Team;
		}
		return A.GetScore() > B.GetScore();
	});
	return Out;
}

bool AZSGameState::AreEnemies(const APlayerState* A, const APlayerState* B) const
{
	const AZSPlayerState* ZA = Cast<AZSPlayerState>(A);
	const AZSPlayerState* ZB = Cast<AZSPlayerState>(B);
	if (!ZA || !ZB || ZA == ZB)
	{
		return false;
	}
	if (NumTeams == 0)
	{
		return true;
	}
	return ZA->Team != ZB->Team;
}
