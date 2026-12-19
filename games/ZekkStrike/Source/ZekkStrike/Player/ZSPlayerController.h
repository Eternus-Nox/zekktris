#pragma once

#include "CoreMinimal.h"
#include "GameFramework/PlayerController.h"
#include "Core/ZSTypes.h"
#include "ZSPlayerController.generated.h"

class UZSInputSet;
class AZSCharacter;

struct FZSDamageIndicator
{
	FVector From;
	float Time = 0.f;
};

struct FZSScorePopup
{
	FString Text;
	int32 Points = 0;
	float Time = 0.f;
};

UCLASS()
class AZSPlayerController : public APlayerController
{
	GENERATED_BODY()

public:
	AZSPlayerController();

	virtual void BeginPlay() override;
	virtual void SetupInputComponent() override;
	virtual void OnPossess(APawn* InPawn) override;
	virtual void AcknowledgePossession(APawn* InPawn) override;

	UZSInputSet* GetInputSet();
	const FZSUserSettings& GetUserSettings() const;
	bool IsMenuOpen() const { return bPauseMenuOpen; }

	// Loadouts ----------------------------------------------------------------
	/** Server copy of this player's classes (sent on join). */
	TArray<FZSLoadout> ServerLoadouts;
	int32 ServerSelectedClass = 0;
	FZSLoadout GetLoadoutForSpawn() const;

	UFUNCTION(Server, Reliable)
	void ServerSetLoadouts(const TArray<FZSLoadout>& Loadouts, int32 SelectedClass);

	UFUNCTION(Server, Reliable)
	void ServerSelectClass(int32 ClassIndex);

	UFUNCTION(Server, Reliable)
	void ServerSetName(const FString& Name);

	// Feedback from the server ------------------------------------------------
	UFUNCTION(Client, Unreliable)
	void ClientHitMarker(bool bHeadshot, bool bKill);

	UFUNCTION(Client, Unreliable)
	void ClientDamageTaken(FVector_NetQuantize From, float Amount);

	UFUNCTION(Client, Reliable)
	void ClientOnKilled(APlayerState* KillerState, AActor* KillerPawn, const FString& WeaponName, float RespawnDelay);

	UFUNCTION(Client, Unreliable)
	void ClientScorePopup(const FString& Text, int32 Points);

	UFUNCTION(Client, Reliable)
	void ClientKillstreakEarned(EZSKillstreak Streak);

	void ReturnToMenu();

	// HUD state (local) -----------------------------------------------------
	float HitMarkerTime = -10.f;
	bool bHitMarkerHead = false;
	bool bHitMarkerKill = false;
	TArray<FZSDamageIndicator> DamageIndicators;
	TArray<FZSScorePopup> ScorePopups;
	bool bScoreboardHeld = false;
	bool bPauseMenuOpen = false;
	int32 PauseCursor = 0;
	bool bPauseClassPicker = false;
	FString KilledByName;
	FString KilledByWeapon;
	float DeathTime = -10.f;
	float RespawnAt = 0.f;
	bool bSpectatingRound = false;
	int32 PendingClass = 0;

	float GetRespawnSecondsLeft() const;

protected:
	void OnScoreboardPressed() { bScoreboardHeld = true; }
	void OnScoreboardReleased() { bScoreboardHeld = false; }
	void OnPausePressed();
	void OnMenuUp();
	void OnMenuDown();
	void OnMenuConfirm();
	void OnMenuBack();
	void OnSpectateNext();
	void SetPauseMenu(bool bOpen);
	void SendLoadouts();

	UPROPERTY()
	TObjectPtr<UZSInputSet> InputSet;

	int32 SpectateIndex = 0;

private:
	/** Quitting is in progress (the host waits a moment to hand the match over). */
	bool bLeaving = false;
};
