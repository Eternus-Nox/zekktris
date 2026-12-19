#include "Online/ZSSessionSubsystem.h"
#include "ZekkStrike.h"
#include "Core/ZSGameInstance.h"
#include "Online/ZSParty.h"
#include "OnlineSubsystem.h"
#include "Interfaces/OnlineExternalUIInterface.h"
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
	const FName KeyParty(TEXT("ZSPARTY"));
	const FName KeyPrivate(TEXT("ZSPRIVATE"));

	void SetSearchFlags(FOnlineSessionSearch& Search)
	{
#if defined(SEARCH_LOBBIES)
		Search.QuerySettings.Set(SEARCH_LOBBIES, true, EOnlineComparisonOp::Equals);
#elif defined(SEARCH_PRESENCE)
		Search.QuerySettings.Set(SEARCH_PRESENCE, true, EOnlineComparisonOp::Equals);
#endif
	}
}

void UZSSessionSubsystem::Initialize(FSubsystemCollectionBase& Collection)
{
	Super::Initialize(Collection);
	// Accepting a Steam invite (in the overlay or from the friends list) joins that party.
	if (IOnlineSubsystem* OSS = IOnlineSubsystem::Get())
	{
		if (IOnlineSessionPtr Sessions = OSS->GetSessionInterface())
		{
			InviteHandle = Sessions->AddOnSessionUserInviteAcceptedDelegate_Handle(
				FOnSessionUserInviteAcceptedDelegate::CreateUObject(this, &UZSSessionSubsystem::OnInviteAccepted));
		}
	}
}

void UZSSessionSubsystem::Deinitialize()
{
	if (IOnlineSubsystem* OSS = IOnlineSubsystem::Get())
	{
		if (IOnlineSessionPtr Sessions = OSS->GetSessionInterface())
		{
			Sessions->ClearOnSessionUserInviteAcceptedDelegate_Handle(InviteHandle);
		}
	}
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
	Purpose = EPurpose::Match;
	bHostAfterDestroy = false;
	AfterDestroy = nullptr;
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
			int32 Mode = -1, Version = -1, Private = 0;
			FString Party;
			Result.Session.SessionSettings.Get(KeyMode, Mode);
			Result.Session.SessionSettings.Get(KeyVersion, Version);
			Result.Session.SessionSettings.Get(KeyPrivate, Private);
			Result.Session.SessionSettings.Get(KeyParty, Party);
			// Party lobbies and private party matches are not for strangers.
			if (Mode != static_cast<int32>(Pending.Mode) || Version != SessionVersion || Private != 0 || !Party.IsEmpty()
				|| Result.Session.NumOpenPublicConnections <= 0)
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
		if (Purpose == EPurpose::JoinParty)
		{
			Sessions->DestroySession(NAME_GameSession);
			Fail(Result == EOnJoinSessionCompleteResult::SessionIsFull ? TEXT("That party is full") : TEXT("Could not join the party"));
			return;
		}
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
	if (Purpose == EPurpose::JoinParty)
	{
		Status = TEXT("Joining the party");
		UE_LOG(LogZekk, Log, TEXT("Party: joining the lobby at %s"), *Address);
	}
	else
	{
		Status = TEXT("Connecting to host");
		// Tell the match which party we are in so it keeps us on our friends' team.
		Address += PartyOption();
	}
	if (bMigrating)
	{
		UE_LOG(LogZekk, Log, TEXT("%s: joining the match at %s"), *MigrationLabel(), *Address);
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
	Purpose = EPurpose::Match;
	AfterDestroy = nullptr;
	if (Sessions->GetNamedSession(NAME_GameSession))
	{
		bHostAfterDestroy = true;
		State = EState::Destroying;
		DestroyHandle = Sessions->AddOnDestroySessionCompleteDelegate_Handle(FOnDestroySessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnDestroyComplete));
		Sessions->DestroySession(NAME_GameSession);
		return;
	}

	State = EState::Creating;
	Status = !bMigrating ? TEXT("No close lobby found - hosting a new one")
		: MigrationSnap.bPartyLaunch ? TEXT("You have the best connection - hosting your party's match")
		: TEXT("Host migration: you are the new host");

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
		if (MigrationSnap.bPrivate)
		{
			// Still advertised so the party can find it, but quickplay skips it.
			SessionSettings.Set(KeyPrivate, 1, EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
		}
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
		Fail(Purpose == EPurpose::CreateParty ? TEXT("Could not create a party") : TEXT("Could not create a lobby"));
		return;
	}
	State = EState::InSession;
	if (Purpose == EPurpose::CreateParty)
	{
		Status = TEXT("Party lobby open");
		UGameplayStatics::OpenLevel(GetGameInstance(), FName(UZSGameInstance::MatchMap), true,
			FString::Printf(TEXT("game=party?listen?code=%s"), *PartyCodeWanted));
		return;
	}
	Status = TEXT("Hosting");
	const int32 Seed = Pending.Seed != 0 ? Pending.Seed : FMath::RandRange(1, 999999);
	FString Options = UZSGameInstance::BuildMatchOptions(Pending, Seed) + TEXT("?listen");
	if (bMigrating)
	{
		// The game mode reads the snapshot from the game instance and carries the match on.
		UE_LOG(LogZekk, Log, TEXT("%s: hosting match %s"), *MigrationLabel(), *MigrationSnap.MigrationId);
		Options += TEXT("?migrate=1");
		EndMigration();
	}
	Options += PartyOption();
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
	if (AfterDestroy)
	{
		TFunction<void()> Next = MoveTemp(AfterDestroy);
		AfterDestroy = nullptr;
		Next();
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
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
	}
	ClearDelegates();
	AfterDestroy = nullptr;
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
	AfterDestroy = nullptr;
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
	AfterDestroy = nullptr;
	Purpose = EPurpose::Match;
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
	UE_LOG(LogZekk, Log, TEXT("%s: we are host candidate #%d of %d"), *MigrationLabel(), Index, Snapshot.Successors.Num());

	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions->GetNamedSession(NAME_GameSession))
	{
		// Still registered in the old host's session: leave it first.
		State = EState::Destroying;
		Status = MigrationLabel() + TEXT(": leaving the old lobby");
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
		Fail(MigrationSnap.bPartyLaunch ? TEXT("Party match failed to start - nobody could host") : TEXT("Host migration failed - nobody could take over"));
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
	Status = FString::Printf(TEXT("%s: finding the host (you take over in %ds if nobody does)"), *MigrationLabel(), Wait);
	if (Index >= MigrationSnap.Successors.Num())
	{
		Status = MigrationLabel() + TEXT(": finding the host");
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
	Status = FString::Printf(TEXT("%s: joining %s's PC"), *MigrationLabel(), *Found->Session.OwningUserName);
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
	const TArray<int32> Ranked = RankHosts(PingMatrix);
	return Ranked.Num() > 0 ? Ranked[0] : INDEX_NONE;
}

TArray<int32> UZSSessionSubsystem::RankHosts(const TArray<TArray<float>>& PingMatrix)
{
	struct FCandidate
	{
		int32 Index;
		float Worst;
		float Average;
	};
	TArray<FCandidate> Candidates;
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
		Candidates.Add({ Candidate, Worst, Count > 0 ? Sum / Count : 0.f });
	}
	// Lowest worst-case ping keeps the match fair for everyone; average breaks ties.
	Candidates.StableSort([](const FCandidate& A, const FCandidate& B)
	{
		if (FMath::Abs(A.Worst - B.Worst) > 1.f)
		{
			return A.Worst < B.Worst;
		}
		if (FMath::Abs(A.Average - B.Average) > 1.f)
		{
			return A.Average < B.Average;
		}
		return A.Index < B.Index;
	});
	TArray<int32> Order;
	for (const FCandidate& C : Candidates)
	{
		Order.Add(C.Index);
	}
	return Order;
}

// --------------------------------------------------------------------------------- parties

FString UZSSessionSubsystem::PartyOption() const
{
	const UZSGameInstance* GI = Cast<UZSGameInstance>(GetGameInstance());
	return GI && !GI->PartyCode.IsEmpty() ? FString::Printf(TEXT("?party=%s"), *GI->PartyCode) : FString();
}

FString UZSSessionSubsystem::MigrationLabel() const
{
	return MigrationSnap.bPartyLaunch ? TEXT("Party") : TEXT("Host migration");
}

void UZSSessionSubsystem::DestroyThen(TFunction<void()> Next)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid() && Sessions->GetNamedSession(NAME_GameSession))
	{
		State = EState::Destroying;
		bHostAfterDestroy = false;
		AfterDestroy = MoveTemp(Next);
		DestroyHandle = Sessions->AddOnDestroySessionCompleteDelegate_Handle(FOnDestroySessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnDestroyComplete));
		if (Sessions->DestroySession(NAME_GameSession))
		{
			return;
		}
		Sessions->ClearOnDestroySessionCompleteDelegate_Handle(DestroyHandle);
		Next = MoveTemp(AfterDestroy);
		AfterDestroy = nullptr;
	}
	Next();
}

void UZSSessionSubsystem::CreateParty(const FString& Code)
{
	if (!GetSessions().IsValid())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	if (bMigrating)
	{
		EndMigration();
	}
	ClearDelegates();
	Purpose = EPurpose::CreateParty;
	PartyCodeWanted = Code.IsEmpty() ? AZSPartyGameMode::MakeCode() : Code;
	Status = TEXT("Opening a party lobby");
	DestroyThen([this]() { CreatePartyNow(); });
}

void UZSSessionSubsystem::CreatePartyNow()
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	Purpose = EPurpose::CreateParty;
	State = EState::Creating;
	Status = TEXT("Opening a party lobby");

	FOnlineSessionSettings SessionSettings;
	SessionSettings.bIsLANMatch = IsLan();
	SessionSettings.NumPublicConnections = AZSPartyGameMode::MaxPartySize;
	SessionSettings.NumPrivateConnections = 0;
	SessionSettings.bShouldAdvertise = true;
	SessionSettings.bAllowJoinInProgress = true;
	SessionSettings.bAllowInvites = true;
	SessionSettings.bAllowJoinViaPresence = true;
	SessionSettings.bUsesPresence = true;
	SessionSettings.bUseLobbiesIfAvailable = true;
	SessionSettings.BuildUniqueId = SessionVersion;
	SessionSettings.Set(KeyParty, PartyCodeWanted, EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);
	SessionSettings.Set(KeyVersion, SessionVersion, EOnlineDataAdvertisementType::ViaOnlineServiceAndPing);

	CreateHandle = Sessions->AddOnCreateSessionCompleteDelegate_Handle(FOnCreateSessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnCreateComplete));
	if (!Sessions->CreateSession(0, NAME_GameSession, SessionSettings))
	{
		Sessions->ClearOnCreateSessionCompleteDelegate_Handle(CreateHandle);
		Fail(TEXT("Could not create a party"));
	}
}

void UZSSessionSubsystem::FindParties()
{
	if (!GetSessions().IsValid())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	ClearDelegates();
	Purpose = EPurpose::BrowseParties;
	PartyCodeWanted.Reset();
	DestroyThen([this]() { StartPartySearch(); });
}

void UZSSessionSubsystem::JoinPartyByCode(const FString& Code)
{
	if (!GetSessions().IsValid() || Code.IsEmpty())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	ClearDelegates();
	Purpose = EPurpose::JoinParty;
	PartyCodeWanted = Code;
	DestroyThen([this]() { StartPartySearch(); });
}

void UZSSessionSubsystem::StartPartySearch()
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	State = EState::Searching;
	Status = PartyCodeWanted.IsEmpty() ? TEXT("Looking for parties") : FString::Printf(TEXT("Looking for party %s"), *PartyCodeWanted);
	PartyListings.Reset();
	PartySearch = MakeShared<FOnlineSessionSearch>();
	PartySearch->MaxSearchResults = 100;
	PartySearch->bIsLanQuery = IsLan();
	SetSearchFlags(*PartySearch);
	FindHandle = Sessions->AddOnFindSessionsCompleteDelegate_Handle(FOnFindSessionsCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnPartyFindComplete));
	if (!Sessions->FindSessions(0, PartySearch.ToSharedRef()))
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
		Fail(TEXT("Could not search for parties"));
	}
}

void UZSSessionSubsystem::OnPartyFindComplete(bool bWasSuccessful)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (Sessions.IsValid())
	{
		Sessions->ClearOnFindSessionsCompleteDelegate_Handle(FindHandle);
	}
	if (State != EState::Searching || !Sessions.IsValid() || !PartySearch.IsValid())
	{
		return;
	}
	PartyListings.Reset();
	if (bWasSuccessful)
	{
		for (int32 Index = 0; Index < PartySearch->SearchResults.Num(); ++Index)
		{
			const FOnlineSessionSearchResult& Result = PartySearch->SearchResults[Index];
			FString Code;
			int32 Version = -1;
			Result.Session.SessionSettings.Get(KeyParty, Code);
			Result.Session.SessionSettings.Get(KeyVersion, Version);
			if (Code.IsEmpty() || Version != SessionVersion)
			{
				continue;
			}
			FZSPartyListing& Listing = PartyListings.AddDefaulted_GetRef();
			Listing.Code = Code;
			Listing.Leader = Result.Session.OwningUserName;
			Listing.MaxMembers = Result.Session.SessionSettings.NumPublicConnections;
			Listing.Members = FMath::Max(1, Listing.MaxMembers - Result.Session.NumOpenPublicConnections);
			Listing.Ping = Result.PingInMs;
			Listing.ResultIndex = Index;
		}
	}
	PartyListings.Sort([](const FZSPartyListing& A, const FZSPartyListing& B) { return A.Ping < B.Ping; });

	if (Purpose == EPurpose::JoinParty)
	{
		const FZSPartyListing* Match = PartyListings.FindByPredicate([this](const FZSPartyListing& L) { return L.Code == PartyCodeWanted; });
		if (!Match)
		{
			Fail(FString::Printf(TEXT("Party %s isn't open right now"), *PartyCodeWanted));
			return;
		}
		JoinPartyResult(PartySearch->SearchResults[Match->ResultIndex]);
		return;
	}
	State = EState::Idle;
	Status = PartyListings.Num() > 0 ? FString::Printf(TEXT("%d part%s found"), PartyListings.Num(), PartyListings.Num() == 1 ? TEXT("y") : TEXT("ies"))
		: TEXT("No parties found - create one and invite your friends");
}

void UZSSessionSubsystem::JoinParty(const FZSPartyListing& Listing)
{
	if (!PartySearch.IsValid() || !PartySearch->SearchResults.IsValidIndex(Listing.ResultIndex))
	{
		Fail(TEXT("That party is gone - refresh the list"));
		return;
	}
	ClearDelegates();
	Purpose = EPurpose::JoinParty;
	PartyCodeWanted = Listing.Code;
	JoinPartyResult(PartySearch->SearchResults[Listing.ResultIndex]);
}

void UZSSessionSubsystem::JoinPartyResult(const FOnlineSessionSearchResult& Result)
{
	IOnlineSessionPtr Sessions = GetSessions();
	if (!Sessions.IsValid())
	{
		Fail(TEXT("Parties need online services"));
		return;
	}
	Purpose = EPurpose::JoinParty;
	const FOnlineSessionSearchResult Copy = Result;
	DestroyThen([this, Copy]()
	{
		IOnlineSessionPtr Inner = GetSessions();
		if (!Inner.IsValid())
		{
			Fail(TEXT("Parties need online services"));
			return;
		}
		Purpose = EPurpose::JoinParty;
		State = EState::Joining;
		Status = FString::Printf(TEXT("Joining %s's party"), *Copy.Session.OwningUserName);
		JoinHandle = Inner->AddOnJoinSessionCompleteDelegate_Handle(FOnJoinSessionCompleteDelegate::CreateUObject(this, &UZSSessionSubsystem::OnJoinComplete));
		if (!Inner->JoinSession(0, NAME_GameSession, Copy))
		{
			Inner->ClearOnJoinSessionCompleteDelegate_Handle(JoinHandle);
			Fail(TEXT("Could not join the party"));
		}
	});
}

bool UZSSessionSubsystem::ShowInviteUI()
{
	const IOnlineSubsystem* OSS = Online::GetSubsystem(GetWorld());
	if (!OSS || IsLan())
	{
		return false;
	}
	IOnlineExternalUIPtr ExternalUI = OSS->GetExternalUIInterface();
	return ExternalUI.IsValid() && ExternalUI->ShowInviteUI(0, NAME_GameSession);
}

void UZSSessionSubsystem::OnInviteAccepted(const bool bWasSuccessful, const int32 ControllerId, FUniqueNetIdPtr UserId, const FOnlineSessionSearchResult& InviteResult)
{
	if (!bWasSuccessful || !InviteResult.IsValid())
	{
		return;
	}
	FString Code;
	InviteResult.Session.SessionSettings.Get(KeyParty, Code);
	UE_LOG(LogZekk, Log, TEXT("Party: invite accepted (party %s)"), *Code);
	if (bMigrating)
	{
		EndMigration();
	}
	ClearDelegates();
	if (UZSGameInstance* GI = Cast<UZSGameInstance>(GetGameInstance()))
	{
		GI->PartyCode = Code;
		GI->bPartyLeader = false;
	}
	PartyCodeWanted = Code;
	JoinPartyResult(InviteResult);
}
