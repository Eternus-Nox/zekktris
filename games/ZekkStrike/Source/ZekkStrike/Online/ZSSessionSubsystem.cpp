#include "Online/ZSSessionSubsystem.h"
#include "ZekkStrike.h"
#include "Core/ZSGameInstance.h"
#include "OnlineSubsystem.h"
#include "OnlineSubsystemUtils.h"
#include "OnlineSessionSettings.h"
#include "Kismet/GameplayStatics.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"

namespace
{
	const FName KeyMode(TEXT("ZSMODE"));
	const FName KeyVersion(TEXT("ZSVER"));
	const FName KeySize(TEXT("ZSSIZE"));
}

void UZSSessionSubsystem::Deinitialize()
{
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
		// Lobby filled up or vanished: host instead.
		UE_LOG(LogZekk, Warning, TEXT("Online: join failed (%d), hosting instead"), static_cast<int32>(Result));
		Sessions->DestroySession(NAME_GameSession);
		HostSession(Pending);
		return;
	}
	State = EState::InSession;
	Status = TEXT("Connecting to host");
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
	Status = TEXT("No close lobby found - hosting a new one");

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
	UGameplayStatics::OpenLevel(GetGameInstance(), FName(UZSGameInstance::MatchMap), true, UZSGameInstance::BuildMatchOptions(Pending, Seed) + TEXT("?listen"));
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
	else
	{
		StartSearch();
	}
}

// --------------------------------------------------------------------------------- leave / cancel

void UZSSessionSubsystem::CancelSearch()
{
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
