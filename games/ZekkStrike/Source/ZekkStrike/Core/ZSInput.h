#pragma once

#include "CoreMinimal.h"
#include "UObject/Object.h"
#include "InputActionValue.h"
#include "ZSInput.generated.h"

class UInputAction;
class UInputMappingContext;
struct FKey;

/**
 * All input actions and mapping contexts, built in code so the project needs no input
 * assets. Keyboard + mouse and gamepad are both mapped (CoD-style defaults).
 */
UCLASS()
class UZSInputSet : public UObject
{
	GENERATED_BODY()

public:
	void Build();

	UPROPERTY() TObjectPtr<UInputMappingContext> GameplayContext;
	UPROPERTY() TObjectPtr<UInputMappingContext> MenuContext;

	// Gameplay
	UPROPERTY() TObjectPtr<UInputAction> Move;
	UPROPERTY() TObjectPtr<UInputAction> LookMouse;
	UPROPERTY() TObjectPtr<UInputAction> LookStick;
	UPROPERTY() TObjectPtr<UInputAction> Jump;
	UPROPERTY() TObjectPtr<UInputAction> Crouch;
	UPROPERTY() TObjectPtr<UInputAction> Sprint;
	UPROPERTY() TObjectPtr<UInputAction> Fire;
	UPROPERTY() TObjectPtr<UInputAction> Aim;
	UPROPERTY() TObjectPtr<UInputAction> Reload;
	UPROPERTY() TObjectPtr<UInputAction> SwitchWeapon;
	UPROPERTY() TObjectPtr<UInputAction> Weapon1;
	UPROPERTY() TObjectPtr<UInputAction> Weapon2;
	UPROPERTY() TObjectPtr<UInputAction> Melee;
	UPROPERTY() TObjectPtr<UInputAction> Grenade;
	UPROPERTY() TObjectPtr<UInputAction> Killstreak;
	UPROPERTY() TObjectPtr<UInputAction> Interact;
	UPROPERTY() TObjectPtr<UInputAction> Scoreboard;
	UPROPERTY() TObjectPtr<UInputAction> Pause;

	// Menus
	UPROPERTY() TObjectPtr<UInputAction> MenuUp;
	UPROPERTY() TObjectPtr<UInputAction> MenuDown;
	UPROPERTY() TObjectPtr<UInputAction> MenuLeft;
	UPROPERTY() TObjectPtr<UInputAction> MenuRight;
	UPROPERTY() TObjectPtr<UInputAction> MenuConfirm;
	UPROPERTY() TObjectPtr<UInputAction> MenuBack;
	UPROPERTY() TObjectPtr<UInputAction> MenuAlt;

private:
	UInputAction* MakeAction(const TCHAR* Name, bool bAxis2D);
	void Map(UInputMappingContext* Context, UInputAction* Action, const FKey& Key, bool bNegate = false, bool bSwizzle = false, float DeadZone = 0.f);
};
