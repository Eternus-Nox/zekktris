#include "Online/ZSParty.h"
#include "ZekkStrike.h"
#include "Online/ZSSessionSubsystem.h"
#include "Online/ZSPingProbe.h"
#include "Core/ZSGameInstance.h"
#include "Player/ZSMenuPlayerController.h"
#include "GameFramework/GameSession.h"
#include "Engine/NetConnection.h"
#include "Engine/World.h"
#include "Kismet/GameplayStatics.h"
#include "Net/UnrealNetwork.h"
#include "TimerManager.h"

// ----------------------------------------------------------------------------- player state

void AZSPartyPlayerState::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSPartyPlayerState, bLeader);
	DOREPLIFETIME(AZSPartyPlayerState, bReady);
	DOREPLIFETIME(AZSPartyPlayerState, MemberKey);
	DOREPLIFETIME(AZSPartyPlayerState, ProbeAddress);
}

// ----------------------------------------------------------------------------- game state

void AZSPartyState::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSPartyState, PartyCode);
	DOREPLIFETIME(AZSPartyState, Settings);
	DOREPLIFETIME(AZSPartyState, bPrivateMatch);
	DOREPLIFETIME(AZSPartyState, Phase);
	DOREPLIFETIME(AZSPartyState, ProbeRound);
	DOREPLIFETIME(AZSPartyState, StatusText);
}

TArray<AZSPartyPlayerState*> AZSPartyState::GetMembers() const
{
	TArray<AZSPartyPlayerState*> Members;
	for (APlayerState* PS : PlayerArray)
	{
		if (AZSPartyPlayerState* Member = Cast<AZSPartyPlayerState>(PS))
		{
			Members.Add(Member);
		}
	}
	Members.Sort([](const AZSPartyPlayerState& A, const AZSPartyPlayerState& B)
	{
		if (A.bLeader != B.bLeader)
		{
			return A.bLeader;
		}
		return A.GetPlayerId() < B.GetPlayerId();
	});
	return Members;
}

AZSPartyPlayerState* AZSPartyState::GetLeader() const
{
	for (APlayerState* PS : PlayerArray)
	{
		AZSPartyPlayerState* Member = Cast<AZSPartyPlayerState>(PS);
		if (Member && Member->bLeader)
		{
			return Member;
		}
	}
	return nullptr;
}

TArray<FString> AZSPartyState::GetNotReady() const
{
	TArray<FString> Names;
	for (const AZSPartyPlayerState* Member : GetMembers())
	{
		if (!Member->bLeader && !Member->bReady)
		{
			Names.Add(Member->GetPlayerName());
		}
	}
	return Names;
}

// ----------------------------------------------------------------------------- game mode

AZSPartyGameMode::AZSPartyGameMode()
{
	GameStateClass = AZSPartyState::StaticClass();
	PlayerStateClass = AZSPartyPlayerState::StaticClass();
	PrimaryActorTick.bCanEverTick = true;
	bUseSeamlessTravel = false;
}

AZSPartyState* AZSPartyGameMode::GetPartyState() const
{
	return GetGameState<AZSPartyState>();
}

FString AZSPartyGameMode::MakeCode()
{
	// No 0/O or 1/I so it can be read out over voice chat.
	static const TCHAR Alphabet[] = TEXT("ABCDEFGHJKLMNPQRSTUVWXYZ23456789");
	const int32 Count = UE_ARRAY_COUNT(Alphabet) - 1;
	FString Code;
	for (int32 Index = 0; Index < 5; ++Index)
	{
		Code.AppendChar(Alphabet[FMath::RandRange(0, Count - 1)]);
	}
	return Code;
}

FString AZSPartyGameMode::KeyFor(const APlayerState* PS)
{
	if (!PS)
	{
		return FString();
	}
	// Must match AZSPlayerState::GetMigrationKey for humans, so the match recognises us.
	const FUniqueNetIdRepl& Id = PS->GetUniqueId();
	return Id.IsValid() ? Id.ToString() : TEXT("name:") + PS->GetPlayerName();
}

TArray<int32> AZSPartyGameMode::AssignTeams(EZSMode Mode, int32 LobbySize, int32 PartySize, FRandomStream& Rng)
{
	TArray<int32> Teams;
	Teams.Init(ZS_NO_TEAM, PartySize);
	if (Mode == EZSMode::Duos)
	{
		for (int32 Index = 0; Index < PartySize; ++Index)
		{
			Teams[Index] = Index / 2;
		}
		return Teams;
	}
	if (!ZS::IsTeamMode(Mode))
	{
		return Teams; // free for all: no teams
	}
	const int32 PerTeam = FMath::Max(1, LobbySize / 2);
	const int32 Side = Rng.RandRange(0, 1);
	for (int32 Index = 0; Index < PartySize; ++Index)
	{
		// Whole party on one side when it fits, otherwise alternate so it stays even.
		Teams[Index] = PartySize <= PerTeam ? Side : (Index + Side) % 2;
	}
	return Teams;
}

void AZSPartyGameMode::InitGame(const FString& MapName, const FString& Options, FString& ErrorMessage)
{
	Super::InitGame(MapName, Options, ErrorMessage);
	if (GameSession)
	{
		GameSession->MaxPlayers = MaxPartySize;
	}
	FString Code = UGameplayStatics::ParseOption(Options, TEXT("code"));
	if (Code.IsEmpty())
	{
		Code = MakeCode();
	}
	UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	if (GI)
	{
		GI->PartyCode = Code;
		GI->bPartyLeader = true;
	}
	if (AZSPartyState* PS = GetPartyState())
	{
		PS->PartyCode = Code;
		if (GI)
		{
			PS->Settings = GI->Match;
			PS->bPrivateMatch = GI->bPartyPrivate;
		}
	}
	UE_LOG(LogZekk, Log, TEXT("Party %s: lobby open"), *Code);
}

void AZSPartyGameMode::PreLogin(const FString& Options, const FString& Address, const FUniqueNetIdRepl& UniqueId, FString& ErrorMessage)
{
	Super::PreLogin(Options, Address, UniqueId, ErrorMessage);
	const AZSPartyState* PS = GetPartyState();
	if (ErrorMessage.IsEmpty() && PS && PS->Phase != EZSPartyPhase::Lobby)
	{
		ErrorMessage = TEXT("The party is starting a match");
	}
	if (ErrorMessage.IsEmpty() && PS && PS->PlayerArray.Num() >= MaxPartySize)
	{
		ErrorMessage = TEXT("The party is full");
	}
}

void AZSPartyGameMode::PostLogin(APlayerController* NewPlayer)
{
	Super::PostLogin(NewPlayer);
	AZSPartyPlayerState* PS = NewPlayer ? NewPlayer->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	if (!PS)
	{
		return;
	}
	PS->bLeader = NewPlayer->IsLocalController();
	PS->bReady = PS->bLeader;
	PS->MemberKey = KeyFor(PS);
}

void AZSPartyGameMode::MemberHello(APlayerController* PC, const FString& Name, int32 ProbePort)
{
	AZSPartyPlayerState* PS = PC ? PC->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	if (!PS)
	{
		return;
	}
	if (!Name.IsEmpty())
	{
		PS->SetPlayerName(Name.Left(20));
	}
	PS->MemberKey = KeyFor(PS);
	// Where the others can probe this member: the address the leader sees it at.
	PS->ProbeAddress.Reset();
	if (UNetConnection* Connection = PC->GetNetConnection())
	{
		if (!PC->IsLocalController() && ProbePort > 0)
		{
			const FString Ip = UZSPingProbe::CleanIp(Connection->LowLevelGetRemoteAddress(false));
			if (!Ip.IsEmpty())
			{
				PS->ProbeAddress = FString::Printf(TEXT("%s:%d"), *Ip, ProbePort);
			}
		}
	}
	if (AZSPartyState* GS = GetPartyState())
	{
		GS->StatusText = FString::Printf(TEXT("%s joined the party"), *PS->GetPlayerName());
	}
}

void AZSPartyGameMode::SetReady(APlayerController* PC, bool bReady)
{
	AZSPartyPlayerState* PS = PC ? PC->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	const AZSPartyState* GS = GetPartyState();
	if (PS && !PS->bLeader && GS && GS->Phase == EZSPartyPhase::Lobby)
	{
		PS->bReady = bReady;
	}
}

void AZSPartyGameMode::SetSettings(APlayerController* PC, const FZSMatchSettings& Settings, bool bPrivate)
{
	AZSPartyPlayerState* PS = PC ? PC->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	AZSPartyState* GS = GetPartyState();
	if (!PS || !PS->bLeader || !GS || GS->Phase != EZSPartyPhase::Lobby)
	{
		return;
	}
	FZSMatchSettings Clean = Settings;
	Clean.Mode = static_cast<EZSMode>(FMath::Clamp(static_cast<int32>(Clean.Mode), 0, ZS_NUM_MODES - 1));
	Clean.MapSize = static_cast<EZSMapSize>(FMath::Clamp(static_cast<int32>(Clean.MapSize), 0, 2));
	Clean.LobbySize = FMath::Clamp(Clean.LobbySize, 2, 24);
	Clean.BotDifficulty = FMath::Clamp(Clean.BotDifficulty, 0, 2);
	Clean.Seed = FMath::Clamp(Clean.Seed, 0, 999999);
	Clean.bOnline = true;
	GS->Settings = Clean;
	GS->bPrivateMatch = bPrivate;
}

void AZSPartyGameMode::RequestStart(APlayerController* PC)
{
	AZSPartyPlayerState* PS = PC ? PC->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	AZSPartyState* GS = GetPartyState();
	if (!PS || !PS->bLeader || !GS || GS->Phase != EZSPartyPhase::Lobby)
	{
		return;
	}
	const TArray<FString> NotReady = GS->GetNotReady();
	if (NotReady.Num() > 0)
	{
		GS->StatusText = FString::Printf(TEXT("Waiting for %s to ready up"), *FString::Join(NotReady, TEXT(", ")));
		return;
	}
	const TArray<AZSPartyPlayerState*> Members = GS->GetMembers();
	for (AZSPartyPlayerState* Member : Members)
	{
		Member->MeasuredPings.Reset();
	}
	GS->Phase = EZSPartyPhase::Probing;
	++GS->ProbeRound;
	GS->StatusText = Members.Num() > 1 ? TEXT("Measuring everyone's connection to pick the best host") : TEXT("Starting");
	// A solo party has nothing to measure.
	ProbeEnd = GetWorld()->GetTimeSeconds() + (Members.Num() > 1 ? ProbeTime : 0.1f);
}

void AZSPartyGameMode::ReportPings(APlayerController* PC, int32 Round, const TArray<FString>& Keys, const TArray<float>& Ms)
{
	AZSPartyPlayerState* PS = PC ? PC->GetPlayerState<AZSPartyPlayerState>() : nullptr;
	const AZSPartyState* GS = GetPartyState();
	if (!PS || !GS || GS->Phase != EZSPartyPhase::Probing || Round != GS->ProbeRound || Keys.Num() != Ms.Num() || Keys.Num() > MaxPartySize)
	{
		return;
	}
	for (int32 Index = 0; Index < Keys.Num(); ++Index)
	{
		if (Ms[Index] >= 0.f && Ms[Index] < 2000.f)
		{
			PS->MeasuredPings.Add(Keys[Index], Ms[Index]);
		}
	}
}

void AZSPartyGameMode::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	const AZSPartyState* GS = GetPartyState();
	if (GS && GS->Phase == EZSPartyPhase::Probing && GetWorld()->GetTimeSeconds() >= ProbeEnd)
	{
		FinishLaunch();
	}
}

void AZSPartyGameMode::FinishLaunch()
{
	AZSPartyState* GS = GetPartyState();
	UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	if (!GS || !GI)
	{
		return;
	}
	const TArray<AZSPartyPlayerState*> Members = GS->GetMembers();
	const int32 Count = Members.Num();
	if (Count == 0 || !Members[0]->bLeader)
	{
		GS->Phase = EZSPartyPhase::Lobby;
		return;
	}

	// Ping matrix: Matrix[Host][Client] = Client's ping if Host were hosting.
	//  - leader hosting: the lobby connection's ping (the leader already IS a host)
	//  - anyone else hosting: what the client measured to them with the probe
	TArray<TArray<float>> Matrix;
	Matrix.SetNum(Count);
	for (int32 Host = 0; Host < Count; ++Host)
	{
		Matrix[Host].Init(0.f, Count);
		for (int32 Client = 0; Client < Count; ++Client)
		{
			if (Host == Client)
			{
				continue;
			}
			if (Host == 0)
			{
				Matrix[Host][Client] = Members[Client]->GetPingInMilliseconds();
				continue;
			}
			const float* Measured = Members[Client]->MeasuredPings.Find(Members[Host]->MemberKey);
			Matrix[Host][Client] = Measured ? *Measured : UnreachablePing;
		}
	}
	const TArray<int32> Ranked = UZSSessionSubsystem::RankHosts(Matrix);
	for (int32 Row = 0; Row < Count; ++Row)
	{
		FString Line;
		for (const float Ping : Matrix[Row])
		{
			Line += FString::Printf(TEXT("%5.0f "), Ping);
		}
		UE_LOG(LogZekk, Log, TEXT("Party ping matrix  %-16s | %s"), *Members[Row]->GetPlayerName(), *Line);
	}

	// The match every member is about to start.
	FZSMatchSettings Settings = GS->Settings;
	Settings.bOnline = true;
	Settings.LobbySize = FMath::Clamp(FMath::Max(Settings.LobbySize, Count), 2, 24);
	if (Settings.Mode == EZSMode::Duos)
	{
		Settings.LobbySize = FMath::Min(24, FMath::Max(4, Settings.LobbySize + (Settings.LobbySize & 1)));
	}
	FRandomStream Rng(FMath::Rand());
	const TArray<int32> Teams = AssignTeams(Settings.Mode, Settings.LobbySize, Count, Rng);

	FZSMigrationSnapshot Snap;
	Snap.bValid = true;
	Snap.bPartyLaunch = true;
	Snap.bPrivate = GS->bPrivateMatch;
	Snap.MigrationId = FGuid::NewGuid().ToString(EGuidFormats::Digits);
	Snap.Settings = Settings;
	Snap.Seed = Settings.Seed != 0 ? Settings.Seed : FMath::RandRange(1, 999999);
	for (const int32 Index : Ranked)
	{
		Snap.Successors.Add(Members[Index]->MemberKey);
	}
	for (int32 Index = 0; Index < Count; ++Index)
	{
		FZSMigrationPlayer& Record = Snap.Players.AddDefaulted_GetRef();
		Record.Key = Members[Index]->MemberKey;
		Record.Name = Members[Index]->GetPlayerName();
		Record.Team = Teams[Index];
	}

	const FString HostName = Ranked.Num() > 0 ? Members[Ranked[0]]->GetPlayerName() : FString();
	GS->Phase = EZSPartyPhase::Launching;
	GS->StatusText = FString::Printf(TEXT("%s has the best connection and will host"), *HostName);
	UE_LOG(LogZekk, Log, TEXT("Party %s: launching %s, %s hosts"), *GS->PartyCode, *ZS::ModeName(Settings.Mode), *HostName);

	// Send everyone off; the leader goes last so the lobby is still up when the others get the word.
	FZSMigrationSnapshot LeaderSnap = Snap;
	for (AZSPartyPlayerState* Member : Members)
	{
		AZSMenuPlayerController* PC = Cast<AZSMenuPlayerController>(Member->GetOwner());
		if (!PC)
		{
			continue;
		}
		Snap.LocalKey = Member->MemberKey;
		if (PC->IsLocalController())
		{
			LeaderSnap.LocalKey = Member->MemberKey;
		}
		else
		{
			PC->ClientPartyLaunch(Snap);
		}
	}
	FTimerHandle Handle;
	GetWorldTimerManager().SetTimer(Handle, FTimerDelegate::CreateWeakLambda(this, [this, LeaderSnap]()
	{
		if (UZSGameInstance* ZGI = GetGameInstance<UZSGameInstance>())
		{
			ZGI->LaunchFromParty(LeaderSnap);
		}
	}), 1.f, false);
}
