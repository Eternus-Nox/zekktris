#include "Online/ZSSessionSubsystem.h"
#include "ZekkStrike.h"
#include "Core/ZSGameInstance.h"
#include "OnlineSubsystem.h"
#include "OnlineSubsystemUtils.h"
#include "OnlineSessionSettings.h"
#include "Kismet/GameplayStatics.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"
#include "TimerManager.h"

namespace
{
	const FName KeyMode(TEXT("ZSMODE"));
	const FName KeyVersion(TEXT("ZSVER"));
	const FName KeySize(TEXT("ZSSIZE"));
	const FName KeyMigrate(TEXT("ZSMIGRATE"));
}

void UZSSessionSubsystem::Deinitialize()
{
	if (UGameInstance* GI = GetGameInstance())
	{
		GI->GetTimerManager().ClearTimer(MigrationTimer);
	}
	ClearDelegates();
	Super::Deinitialize();
}

IOnlineSessionPtr UZSSessionSubsystem::GetSessions() const
{
	const IOnlineSubsystem* OSS = Online::GetSubsystem(GetWorld());
	return OSS ? OSS->GetSessionInterface() : nullptr;
}

bool UZSSessionSubsystem::IsLan() const
{
	const IOnlineSubsystem* OSS = Online::GetSubsystem(GetWorld());
	return !OSS || OSS->GetSubsystemName() == TEXT("NULL");
}

bool UZSSessionSubsystem::IsBusy() const
{
	return State == EState::Destroying || State == EState::Searching || State == EState::Joining || State == EState::Creating;
}

void UZSSessionSubsystem::ClearDelegates()
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		return;
	}
	Sessions->ClearOnDestroySessionCompleteDelegate_Handle(DestroyHandle);
	Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
	Sessions->ClearOnJoinSessionCompleteDelegate_Handle(JoinHandle);
	Sessions->ClearOnCreateSessionCompleteDelegate_Handle(CreateHandle);
}

void UZSSessionSubsystem::Fail(const FString& Reason)
{
	UE_LOG(LogZekk, Warning, TEXT("Online: %s"), *Reason);
	ClearDelegates();
	State = EState::Failed;
	Status = Reason;
	if (bMigrating)
	{
		EndMigration();
	}
}

// --------------------------------------------------------------------------------- quickplay

void UZSSessionSubsystem::QuickPlay(const FZSMatchSettings& Settings)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Online services unavailable - playing offline"));
		if (UZSGameInstance* GI = Cast<UZSGameInstance>(GetGameInstance()))
		{
			GI->StartLocalMatch();
		}
		return;
	}
	Pending = Settings;
	bHostAfterDestroy = false;
	if (Sessions->GetNamedSession(NAME_GameSession))
	{
		// Leave the old lobby first, then search.
		State = EState::Destroying;
		Status = TEXT("Leaving previous lobby");
		DestroyHandle = Sessions->AddOnDestroySessionCompleteDelegate_Handle(FOnDestroySessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnDestroyComplete));
		Sessions->DestroySession(NAME_GameSession);
		return;
	}
	StartSearch();
}

void UZSSessionSubsystem::StartSearch()
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Online services unavailable"));
		return;
	}
	State = EState::Searching;
	Status = FString::Printf(TEXT("Finding the best %s lobby"), *ZS::ModeName(Pending.Mode));

	Search = MakeShared<FOnlineSessionSearch>();
	Search->MaxSearchResults = 100;
	Search->bIsLanQuery = IsLan();
	Search->PingBucketSize = 50;
#if defined(SEARCH_LOBBIES)
	Search->QuerySettings.Set(SEARCH_LOBBIES, true, EOnlineComparisonOp::Equals);
#elif defined(SEARCH_PRESENCE)
	Search->QuerySettings.Set(SEARCH_PRESENCE, true, EOnlineComparisonOp::Equals);
#endif
	Search->QuerySettings.Set(KeyMode, static_cast<int32>(Pending.Mode), EOnlineComparisonOp::Equals);

	FindHandle = Sessions->AddOnFindSessionsCompleteDelegate_Handle(FOnFindSessionsCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnFindComplete));
	if (!Sessions->FindSessions(0, Search.ToSharedRef()))
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
		HostSession(Pending);
	}
}

void UZSSessionSubsystem::OnFindComplete(bool bWasSuccessful)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
	}
	if (State != EState::Searching || !Sessions.IsValid())
	{
		return; // cancelled
	}

	// Rank compatible lobbies by ping: the best connection wins.
	const FOnlineSessionSearchResult* Best = nullptr;
	int32 BestPing = TNumericLimits<int32>::Max();
	if (bWasSuccessful && Search.IsValid())
	{
		for (const FOnlineSessionSearchResult& Result : Search->SearchResults)
		{
			int32 Mode = -1, Version = -1;
			Result.Session.SessionSettings.Get(KeyMode, Mode);
			Result.Session.SessionSettings.Get(KeyVersion, Version);
			if (Mode != static_cast<int32>(Pending.Mode) || Version != SessionVersion || Result.Session.NumOpenPublicConnections <= 0)
			{
				continue;
			}
			const int32 Ping = Result.PingInMs;
			UE_LOG(LogZekk, Log, TEXT("Online: lobby by %s, %d ms, %d open"), *Result.Session.OwningUserName, Ping, Result.Session.NumOpenPublicConnections);
			if (Ping < BestPing)
			{
				BestPing = Ping;
				Best = &Result;
			}
		}
	}

	if (Best && (IsLan() || BestPing <= MaxJoinPingMs))
	{
		State = EState::Joining;
		Status = FString::Printf(TEXT("Joining %s (%d ms)"), *Best->Session.OwningUserName, BestPing);
		JoinHandle = Sessions->AddOnJoinSessionCompleteDelegate_Handle(FOnJoinSessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnJoinComplete));
		if (!Sessions->JoinSession(0, NAME_GameSession, *Best))
		{
			Sessions->ClearOnJoinSessionCompleteDelegate_Handle(JoinHandle);
			HostSession(Pending);
		}
		return;
	}
	// Nobody close by: we become the host.
	HostSession(Pending);
}

void UZSSessionSubsystem::OnJoinComplete(FName SessionName, EOnJoinSessionCompleteResult::Type Result)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnJoinSessionCompleteDelegate_Handle(JoinHandle);
	}
	if (State != EState::Joining || !Sessions.IsValid())
	{
		return;
	}
	FString Address;
	if (Result != EOnJoinSessionCompleteResult::Success || !Sessions->GetResolvedConnectString(SessionName, Address))
	{
		if (bMigrating)
		{
			UE_LOG(LogZekk, Warning, TEXT("Host migration: join failed (%d), retrying"), static_cast<int32>(Result));
			Sessions->DestroySession(NAME_GameSession);
			State = EState::Searching;
			RetryMigrationSoon();
			return;
		}
		// Lobby filled up or vanished: host instead.
		UE_LOG(LogZekk, Warning, TEXT("Online: join failed (%d), hosting instead"), static_cast<int32>(Result));
		Sessions->DestroySession(NAME_GameSession);
		HostSession(Pending);
		return;
	}
	State = EState::InSession;
	Status = TEXT("Connecting to host");
	if (bMigrating)
	{
		UE_LOG(LogZekk, Log, TEXT("Host migration: rejoining the match at %s"), *Address);
		EndMigration();
	}
	if (APlayerController* PC = GetGameInstance()->GetFirstLocalPlayerController())
	{
		PC->ClientTravel(Address, TRAVEL_Absolute);
	}
}

// --------------------------------------------------------------------------------- hosting

void UZSSessionSubsystem::HostSession(const FZSMatchSettings& Settings)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Online services unavailable"));
		return;
	}
	Pending = Settings;
	if (Sessions->GetNamedSession(NAME_GameSession))
	{
		bHostAfterDestroy = true;
		State = EState::Destroying;
		DestroyHandle = Sessions->AddOnDestroySessionCompleteDelegate_Handle(FOnDestroySessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnDestroyComplete));
		Sessions->DestroySession(NAME_GameSession);
		return;
	}

	State = EState::Creating;
	Status = bMigrating ? TEXT("Host migration: you are the new host") : TEXT("No close lobby found - hosting a new one");

	FOnlineSessionSettings SessionSettings;
	SessionSettings.bIsLANMatch = IsLan();
	SessionSettings.NumPublicConnections = FMath::Clamp(Settings.LobbySize, 2, 24);
	SessionSettings.NumPrivateConnections = 0;
	SessionSettings.bShouldAdvertise = true;
	SessionSettings.bAllowJoinInProgress = true;
	SessionSettings.bAllowJoinViaPresence = true;
	SessionSettings.bUsesPresence = true;
	SessionSettings.bUseLobbiesIfAvailable = true;
	SessionSettings.BuildUniqueId = SessionVersion;
	SessionSettings.Set(KeyMode, static_cast<int32>(Settings.Mode), EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	SessionSettings.Set(KeyVersion, SessionVersion, EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	SessionSettings.Set(KeySize, static_cast<int32>(Settings.MapSize), EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	SessionSettings.Set(SETTING_MAPNAME, FString(TEXT("Generated")), EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	if (bMigrating)
	{
		SessionSettings.Set(KeyMigrate, MigrationSnap.MigrationId, EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	}

	CreateHandle = Sessions->AddOnCreateSessionCompleteDelegate_Handle(FOnCreateSessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnCreateComplete));
	if (!Sessions->CreateSession(0, NAME_GameSession, SessionSettings))
	{
		Sessions->ClearOnCreateSessionCompleteDelegate_Handle(CreateHandle);
		Fail(TEXT("Could not create a lobby"));
	}
}

void UZSSessionSubsystem::OnCreateComplete(FName SessionName, bool bWasSuccessful)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnCreateSessionCompleteDelegate_Handle(CreateHandle);
	}
	if (State != EState::Creating)
	{
		if (Sessions.IsValid())
		{
			Sessions->DestroySession(SessionName);
		}
		return;
	}
	if (!bWasSuccessful)
	{
		Fail(TEXT("Could not create a lobby"));
		return;
	}
	State = EState::InSession;
	Status = TEXT("Hosting");
	const int32 Seed = Pending.Seed != 0 ? Pending.Seed : FMath::RandRange(1, 999999);
	FString Options = UZSGameInstance::BuildMatchOptions(Pending, Seed) + TEXT("?listen");
	if (bMigrating)
	{
		// The game mode reads the snapshot from the game instance and carries the match on.
		UE_LOG(LogZekk, Log, TEXT("Host migration: hosting match %s"), *MigrationSnap.MigrationId);
		Options += TEXT("?migrate=1");
		EndMigration();
	}
	UGameplayStatics::OpenLevel(GetGameInstance(), FName(UZSGameInstance::MatchMap), true, Options);
}

void UZSSessionSubsystem::OnDestroyComplete(FName SessionName, bool bWasSuccessful)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnDestroySessionCompleteDelegate_Handle(DestroyHandle);
	}
	if (State != EState::Destroying)
	{
		return;
	}
	if (bHostAfterDestroy)
	{
		bHostAfterDestroy = false;
		HostSession(Pending);
	}
	else if (bMigrating)
	{
		MigrationStep();
	}
	else
	{
		StartSearch();
	}
}

// --------------------------------------------------------------------------------- leave / cancel

void UZSSessionSubsystem::CancelSearch()
{
	if (bMigrating)
	{
		EndMigration();
	}
	IOnlineSessionPtr Sessions = GetSessions();
	if (State == EState::Searching && Sessions.IsValid())
	{
		Sessions->CancelFindSessions();
	}
	ClearDelegates();
	State = EState::Idle;
	Status = TEXT("Cancelled");
	if (Sessions.IsValid() && Sessions->GetNamedSession(NAME_GameSession))
	{
		Sessions->DestroySession(NAME_GameSession);
	}
}

void UZSSessionSubsystem::LeaveSession()
{
	ClearDelegates();
	State = EState::Idle;
	Status.Reset();
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid() && Sessions->GetNamedSession(NAME_GameSession))
	{
		Sessions->DestroySession(NAME_GameSession);
	}
}

// --------------------------------------------------------------------------------- host migration

void UZSSessionSubsystem::BeginMigration(const FZSMigrationSnapshot& Snapshot)
{
	if (!GetSessions().IsValid())
	{
		Fail(TEXT("Host migration failed: online services unavailable"));
		return;
	}
	ClearDelegates();
	bMigrating = true;
	MigrationSnap = Snapshot;
	Pending = Snapshot.Settings;
	Pending.Seed = Snapshot.Seed;
	Pending.bOnline = true;
	MigrationStart = FPlatformTime::Seconds();

	// Everyone agrees on the order because it came from the old host. #0 hosts at once;
	// the rest look for #0 and only step up if it never appears.
	const int32 Index = Snapshot.GetSuccessorIndex();
	MigrationHostAt = MigrationStart + (Index == 0 ? 0.0 : MigrationFirstWait + MigrationStepWait * Index);
	UE_LOG(LogZekk, Log, TEXT("Host migration: we are successor #%d of %d"), Index, Snapshot.Successors.Num());

	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions->GetNamedSession(NAME_GameSession))
	{
		// Still registered in the old host's session: leave it first.
		State = EState::Destroying;
		Status = TEXT("Host migration: leaving the old lobby");
		DestroyHandle = Sessions->AddOnDestroySessionCompleteDelegate_Handle(FOnDestroySessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnDestroyComplete));
		if (Sessions->DestroySession(NAME_GameSession))
		{
			return;
		}
		// Already on its way out (or refused): carry on without waiting for it.
		Sessions->ClearOnDestroySessionCompleteDelegate_Handle(DestroyHandle);
	}
	MigrationStep();
}

void UZSSessionSubsystem::MigrationStep()
{
	if (!bMigrating)
	{
		return;
	}
	const double Now = FPlatformTime::Seconds();
	if (Now - MigrationStart > MigrationGiveUp)
	{
		Fail(TEXT("Host migration failed - nobody could take over"));
		return;
	}
	if (Now >= MigrationHostAt)
	{
		HostSession(Pending);
		return;
	}
	StartMigrationSearch();
}

void UZSSessionSubsystem::StartMigrationSearch()
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Host migration failed: online services unavailable"));
		return;
	}
	State = EState::Searching;
	const int32 Index = MigrationSnap.GetSuccessorIndex();
	const int32 Wait = FMath::Max(0, FMath::CeilToInt(MigrationHostAt - FPlatformTime::Seconds()));
	Status = FString::Printf(TEXT("Host migration: finding the new host (you take over in %ds if nobody does)"), Wait);
	if (Index >= MigrationSnap.Successors.Num())
	{
		Status = TEXT("Host migration: finding the new host");
	}

	Search = MakeShared<FOnlineSessionSearch>();
	Search->MaxSearchResults = 100;
	Search->bIsLanQuery = IsLan();
#if defined(SEARCH_LOBBIES)
	Search->QuerySettings.Set(SEARCH_LOBBIES, true, EOnlineComparisonOp::Equals);
#elif defined(SEARCH_PRESENCE)
	Search->QuerySettings.Set(SEARCH_PRESENCE, true, EOnlineComparisonOp::Equals);
#endif
	Search->QuerySettings.Set(KeyMigrate, MigrationSnap.MigrationId, EOnlineComparisonOp::Equals);

	FindHandle = Sessions->AddOnFindSessionsCompleteDelegate_Handle(FOnFindSessionsCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnMigrationFindComplete));
	if (!Sessions->FindSessions(0, Search.ToSharedRef()))
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
		RetryMigrationSoon();
	}
}

void UZSSessionSubsystem::OnMigrationFindComplete(bool bWasSuccessful)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
	}
	if (!bMigrating || State != EState::Searching || !Sessions.IsValid())
	{
		return;
	}
	const FOnlineSessionSearchResult* Found = nullptr;
	if (bWasSuccessful && Search.IsValid())
	{
		for (const FOnlineSessionSearchResult& Result : Search->SearchResults)
		{
			FString Id;
			Result.Session.SessionSettings.Get(KeyMigrate, Id);
			if (Id == MigrationSnap.MigrationId && Result.Session.NumOpenPublicConnections > 0)
			{
				Found = &Result;
				break;
			}
		}
	}
	if (!Found)
	{
		RetryMigrationSoon();
		return;
	}
	State = EState::Joining;
	Status = FString::Printf(TEXT("Host migration: rejoining on %s's PC"), *Found->Session.OwningUserName);
	JoinHandle = Sessions->AddOnJoinSessionCompleteDelegate_Handle(FOnJoinSessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnJoinComplete));
	if (!Sessions->JoinSession(0, NAME_GameSession, *Found))
	{
		Sessions->ClearOnJoinSessionCompleteDelegate_Handle(JoinHandle);
		RetryMigrationSoon();
	}
}

void UZSSessionSubsystem::RetryMigrationSoon()
{
	if (UGameInstance* GI = GetGameInstance())
	{
		GI->GetTimerManager().SetTimer(MigrationTimer, FTimerDelegate::CreateUObject(this, &UZSSessionSubsystem::MigrationStep), 1.5f, false);
	}
}

void UZSSessionSubsystem::EndMigration()
{
	bMigrating = false;
	if (UGameInstance* GI = GetGameInstance())
	{
		GI->GetTimerManager().ClearTimer(MigrationTimer);
	}
	if (UZSGameInstance* ZGI = Cast<UZSGameInstance>(GetGameInstance()))
	{
		ZGI->bMigrationPending = false;
	}
}

// --------------------------------------------------------------------------------- host election

int32 UZSSessionSubsystem::ElectHost(const TArray<TArray<float>>& PingMatrix)
{
	int32 Best = INDEX_NONE;
	float BestWorst = TNumericLimits<float>::Max();
	float BestAverage = TNumericLimits<float>::Max();
	for (int32 Candidate = 0; Candidate < PingMatrix.Num(); ++Candidate)
	{
		float Worst = 0.f;
		float Sum = 0.f;
		int32 Count = 0;
		for (int32 Other = 0; Other < PingMatrix[Candidate].Num(); ++Other)
		{
			if (Other == Candidate)
			{
				continue;
			}
			const float Ping = PingMatrix[Candidate][Other];
			Worst = FMath::Max(Worst, Ping);
			Sum += Ping;
			++Count;
		}
		const float Average = Count > 0 ? Sum / Count : 0.f;
		// Lowest worst-case ping keeps the match fair for everyone; average breaks ties.
		if (Worst < BestWorst - 1.f || (FMath::Abs(Worst - BestWorst) <= 1.f && Average < BestAverage))
		{
			Best = Candidate;
			BestWorst = Worst;
			BestAverage = Average;
		}
	}
	return Best;
}
