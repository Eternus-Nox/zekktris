#include "Player/ZSPlayerController.h"
#include "TimerManager.h"
#include "Game/ZSGameMode.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "Core/ZSInput.h"
#include "Core/ZSGameInstance.h"
#include "Game/ZSGameState.h"
#include "Weapons/ZSWeaponData.h"
#include "FX/ZSAudio.h"
#include "EnhancedInputComponent.h"
#include "EnhancedInputSubsystems.h"
#include "Engine/LocalPlayer.h"
#include "Engine/World.h"
#include "EngineUtils.h"

AZSPlayerController::AZSPlayerController()
{
	bShowMouseCursor = false;
}

UZSInputSet* AZSPlayerController::GetInputSet()
{
	if (!InputSet)
	{
		InputSet = NewObject<UZSInputSet>(this);
		InputSet->Build();
	}
	return InputSet;
}

const FZSUserSettings& AZSPlayerController::GetUserSettings() const
{
	static const FZSUserSettings Defaults;
	const UZSGameInstance* GI = GetGameInstance<UZSGameInstance>();
	return GI ? GI->User : Defaults;
}

void AZSPlayerController::BeginPlay()
{
	Super::BeginPlay();
	if (!IsLocalController())
	{
		return;
	}
	SetInputMode(FInputModeGameOnly());
	if (UEnhancedInputLocalPlayerSubsystem* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(GetLocalPlayer()))
	{
		Subsystem->ClearAllMappings();
		Subsystem->AddMappingContext(GetInputSet()->GameplayContext, 0);
	}
	SendLoadouts();
}

void AZSPlayerController::SendLoadouts()
{
	if (const UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
	{
		PendingClass = GI->SelectedClass;
		ServerSetLoadouts(GI->Loadouts, GI->SelectedClass);
		ServerSetName(GI->User.PlayerName);
	}
}

void AZSPlayerController::SetupInputComponent()
{
	Super::SetupInputComponent();
	UEnhancedInputComponent* Input = Cast<UEnhancedInputComponent>(InputComponent);
	if (!Input)
	{
		return;
	}
	UZSInputSet* Set = GetInputSet();
	Input->BindAction(Set->Scoreboard, ETriggerEvent::Started, this, &AZSPlayerController::OnScoreboardPressed);
	Input->BindAction(Set->Scoreboard, ETriggerEvent::Completed, this, &AZSPlayerController::OnScoreboardReleased);
	Input->BindAction(Set->Pause, ETriggerEvent::Started, this, &AZSPlayerController::OnPausePressed);
	Input->BindAction(Set->Fire, ETriggerEvent::Started, this, &AZSPlayerController::OnSpectateNext);
	Input->BindAction(Set->MenuUp, ETriggerEvent::Started, this, &AZSPlayerController::OnMenuUp);
	Input->BindAction(Set->MenuDown, ETriggerEvent::Started, this, &AZSPlayerController::OnMenuDown);
	Input->BindAction(Set->MenuConfirm, ETriggerEvent::Started, this, &AZSPlayerController::OnMenuConfirm);
	Input->BindAction(Set->MenuBack, ETriggerEvent::Started, this, &AZSPlayerController::OnMenuBack);
}

void AZSPlayerController::OnPossess(APawn* InPawn)
{
	Super::OnPossess(InPawn);
	bSpectatingRound = false;
}

void AZSPlayerController::AcknowledgePossession(APawn* InPawn)
{
	Super::AcknowledgePossession(InPawn);
	bSpectatingRound = false;
	DeathTime = -10.f;
	DamageIndicators.Reset();
}

// ------------------------------------------------------------------ loadouts

FZSLoadout AZSPlayerController::GetLoadoutForSpawn() const
{
	if (ServerLoadouts.IsValidIndex(ServerSelectedClass))
	{
		return ServerLoadouts[ServerSelectedClass];
	}
	if (IsLocalController())
	{
		if (const UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
		{
			return GI->GetActiveLoadout();
		}
	}
	return ZSWeaponDB::DefaultLoadout(0);
}

void AZSPlayerController::ServerSetLoadouts_Implementation(const TArray<FZSLoadout>& Loadouts, int32 SelectedClass)
{
	ServerLoadouts.Reset();
	for (int32 Index = 0; Index < FMath::Min(Loadouts.Num(), ZS_NUM_CLASSES); ++Index)
	{
		FZSLoadout Clean = Loadouts[Index];
		Clean.Primary = ZSWeaponDB::Sanitize(Clean.Primary, false);
		Clean.Secondary = ZSWeaponDB::Sanitize(Clean.Secondary, true);
		Clean.Name = Clean.Name.Left(24);
		for (int32 Tier = 0; Tier < ZS_NUM_PERK_TIERS; ++Tier)
		{
			Clean.SetPerkChoice(Tier, Clean.GetPerkChoice(Tier));
		}
		ServerLoadouts.Add(Clean);
	}
	ServerSelectedClass = FMath::Clamp(SelectedClass, 0, FMath::Max(0, ServerLoadouts.Num() - 1));

	// Joined a moment ago with the default kit? Swap to the real class.
	AZSCharacter* Character = Cast<AZSCharacter>(GetPawn());
	if (Character && Character->IsAlive() && GetWorld()->GetTimeSeconds() - Character->GetSpawnTime() < 3.f)
	{
		if (AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
		{
			GM->ApplySpawnLoadout(this, Character);
		}
	}
}

void AZSPlayerController::ServerSelectClass_Implementation(int32 ClassIndex)
{
	ServerSelectedClass = FMath::Clamp(ClassIndex, 0, FMath::Max(0, ServerLoadouts.Num() - 1));
	// CoD rule: changing class right after spawning swaps immediately.
	AZSCharacter* Character = Cast<AZSCharacter>(GetPawn());
	if (Character && Character->IsAlive() && GetWorld()->GetTimeSeconds() - Character->GetSpawnTime() < 6.f)
	{
		if (AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
		{
			GM->ApplySpawnLoadout(this, Character);
		}
	}
}

void AZSPlayerController::ServerSetName_Implementation(const FString& Name)
{
	if (PlayerState && !Name.IsEmpty())
	{
		PlayerState->SetPlayerName(Name.Left(20));
	}
}

// ------------------------------------------------------------------ feedback

void AZSPlayerController::ClientHitMarker_Implementation(bool bHeadshot, bool bKill)
{
	HitMarkerTime = GetWorld()->GetTimeSeconds();
	bHitMarkerHead = bHeadshot;
	bHitMarkerKill = bKill;
	ZSAudio::PlayHitMarker(this, bHeadshot, bKill);
}

void AZSPlayerController::ClientDamageTaken_Implementation(FVector_NetQuantize From, float Amount)
{
	FZSDamageIndicator Indicator;
	Indicator.From = From;
	Indicator.Time = GetWorld()->GetTimeSeconds();
	DamageIndicators.Add(Indicator);
	if (DamageIndicators.Num() > 6)
	{
		DamageIndicators.RemoveAt(0);
	}
}

void AZSPlayerController::ClientOnKilled_Implementation(APlayerState* KillerState, AActor* KillerPawn, const FString& WeaponName, float RespawnDelay)
{
	const float Now = GetWorld()->GetTimeSeconds();
	DeathTime = Now;
	KilledByName = KillerState ? KillerState->GetPlayerName() : FString();
	KilledByWeapon = WeaponName;
	bSpectatingRound = RespawnDelay < 0.f;
	RespawnAt = RespawnDelay >= 0.f ? Now + RespawnDelay : 0.f;
	if (KillerPawn && KillerPawn != GetPawn())
	{
		// Death cam: watch the player who got you.
		SetViewTargetWithBlend(KillerPawn, 0.6f);
	}
	bScoreboardHeld = false;
}

void AZSPlayerController::ClientScorePopup_Implementation(const FString& Text, int32 Points)
{
	FZSScorePopup Popup;
	Popup.Text = Text;
	Popup.Points = Points;
	Popup.Time = GetWorld()->GetTimeSeconds();
	ScorePopups.Add(Popup);
	if (ScorePopups.Num() > 5)
	{
		ScorePopups.RemoveAt(0);
	}
}

void AZSPlayerController::ClientKillstreakEarned_Implementation(EZSKillstreak Streak)
{
	if (AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>())
	{
		FZSAnnouncement A;
		A.Type = EZSAnnounce::Message;
		A.Team = ZS_NO_TEAM;
		A.Text = FString::Printf(TEXT("%s ready  -  press 4 to call it in"), *ZS::KillstreakName(Streak));
		A.LocalTime = GetWorld()->GetTimeSeconds();
		GS->Announcements.Add(A);
	}
	ZSAudio::PlayAnnouncerTone(this, true);
}

float AZSPlayerController::GetRespawnSecondsLeft() const
{
	return FMath::Max(0.f, RespawnAt - GetWorld()->GetTimeSeconds());
}

void AZSPlayerController::OnSpectateNext()
{
	if (GetPawn() || !bSpectatingRound || bPauseMenuOpen)
	{
		return;
	}
	const AZSPlayerState* Mine = GetPlayerState<AZSPlayerState>();
	TArray<AZSCharacter*> Alive;
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		if (It->IsAlive() && (!Mine || It->GetTeam() == Mine->Team))
		{
			Alive.Add(*It);
		}
	}
	if (Alive.Num() > 0)
	{
		SpectateIndex = (SpectateIndex + 1) % Alive.Num();
		SetViewTargetWithBlend(Alive[SpectateIndex], 0.3f);
	}
}

// ------------------------------------------------------------------ pause menu

void AZSPlayerController::SetPauseMenu(bool bOpen)
{
	bPauseMenuOpen = bOpen;
	PauseCursor = 0;
	bPauseClassPicker = false;
	if (UEnhancedInputLocalPlayerSubsystem* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(GetLocalPlayer()))
	{
		if (bOpen)
		{
			Subsystem->AddMappingContext(GetInputSet()->MenuContext, 10);
		}
		else
		{
			Subsystem->RemoveMappingContext(GetInputSet()->MenuContext);
		}
	}
	if (AZSCharacter* Character = Cast<AZSCharacter>(GetPawn()))
	{
		Character->SetTriggerHeld(false);
		Character->SetAimHeld(false);
	}
	ZSAudio::PlayUI(this, bOpen);
}

void AZSPlayerController::OnPausePressed()
{
	SetPauseMenu(!bPauseMenuOpen);
}

void AZSPlayerController::OnMenuUp()
{
	if (bPauseMenuOpen)
	{
		const int32 Count = bPauseClassPicker ? ZS_NUM_CLASSES : 3;
		PauseCursor = (PauseCursor + Count - 1) % Count;
		ZSAudio::PlayUI(this, false);
	}
}

void AZSPlayerController::OnMenuDown()
{
	if (bPauseMenuOpen)
	{
		const int32 Count = bPauseClassPicker ? ZS_NUM_CLASSES : 3;
		PauseCursor = (PauseCursor + 1) % Count;
		ZSAudio::PlayUI(this, false);
	}
}

void AZSPlayerController::OnMenuConfirm()
{
	if (!bPauseMenuOpen)
	{
		return;
	}
	ZSAudio::PlayUI(this, true);
	if (bPauseClassPicker)
	{
		PendingClass = PauseCursor;
		if (UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
		{
			GI->SelectedClass = PendingClass;
			GI->Save();
		}
		ServerSelectClass(PendingClass);
		SetPauseMenu(false);
		return;
	}
	switch (PauseCursor)
	{
	case 0:
		SetPauseMenu(false);
		break;
	case 1:
		bPauseClassPicker = true;
		PauseCursor = PendingClass;
		break;
	default:
		ReturnToMenu();
		break;
	}
}

void AZSPlayerController::OnMenuBack()
{
	if (!bPauseMenuOpen)
	{
		return;
	}
	if (bPauseClassPicker)
	{
		bPauseClassPicker = false;
		PauseCursor = 1;
	}
	else
	{
		SetPauseMenu(false);
	}
}

void AZSPlayerController::ReturnToMenu()
{
	if (bLeaving)
	{
		return;
	}
	bLeaving = true;
	// Hosting: hand the match to the next-best player before we go, so it carries on
	// on their PC. A short delay lets the message reach everyone.
	if (GetNetMode() == NM_ListenServer)
	{
		if (AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>())
		{
			GM->NotifyHostLeaving();
			FTimerHandle Handle;
			GetWorldTimerManager().SetTimer(Handle, FTimerDelegate::CreateWeakLambda(this, [this]()
			{
				if (UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
				{
					GI->ReturnToMenu();
				}
			}), 0.5f, false);
			return;
		}
	}
	if (UZSGameInstance* GI = GetGameInstance<UZSGameInstance>())
	{
		GI->ReturnToMenu();
	}
}
