#include "Core/ZSInput.h"
#include "InputAction.h"
#include "InputMappingContext.h"
#include "InputModifiers.h"
#include "InputCoreTypes.h"

UInputAction* UZSInputSet::MakeAction(const TCHAR* Name, bool bAxis2D)
{
	UInputAction* Action = NewObject<UInputAction>(this, FName(Name));
	Action->ValueType = bAxis2D ? EInputActionValueType::Axis2D : EInputActionValueType::Boolean;
	return Action;
}

void UZSInputSet::Map(UInputMappingContext* Context, UInputAction* Action, const FKey& Key, bool bNegate, bool bSwizzle, float DeadZone)
{
	FEnhancedActionKeyMapping& Mapping = Context->MapKey(Action, Key);
	if (DeadZone > 0.f)
	{
		UInputModifierDeadZone* Dead = NewObject<UInputModifierDeadZone>(Context);
		Dead->LowerThreshold = DeadZone;
		Mapping.Modifiers.Add(Dead);
	}
	if (bSwizzle)
	{
		UInputModifierSwizzleAxis* Swizzle = NewObject<UInputModifierSwizzleAxis>(Context);
		Swizzle->Order = EInputAxisSwizzle::YXZ;
		Mapping.Modifiers.Add(Swizzle);
	}
	if (bNegate)
	{
		Mapping.Modifiers.Add(NewObject<UInputModifierNegate>(Context));
	}
}

void UZSInputSet::Build()
{
	GameplayContext = NewObject<UInputMappingContext>(this, TEXT("IMC_Gameplay"));
	MenuContext = NewObject<UInputMappingContext>(this, TEXT("IMC_Menu"));

	Move = MakeAction(TEXT("IA_Move"), true);
	LookMouse = MakeAction(TEXT("IA_LookMouse"), true);
	LookStick = MakeAction(TEXT("IA_LookStick"), true);
	Jump = MakeAction(TEXT("IA_Jump"), false);
	Crouch = MakeAction(TEXT("IA_Crouch"), false);
	Sprint = MakeAction(TEXT("IA_Sprint"), false);
	Fire = MakeAction(TEXT("IA_Fire"), false);
	Aim = MakeAction(TEXT("IA_Aim"), false);
	Reload = MakeAction(TEXT("IA_Reload"), false);
	SwitchWeapon = MakeAction(TEXT("IA_SwitchWeapon"), false);
	Weapon1 = MakeAction(TEXT("IA_Weapon1"), false);
	Weapon2 = MakeAction(TEXT("IA_Weapon2"), false);
	Melee = MakeAction(TEXT("IA_Melee"), false);
	Grenade = MakeAction(TEXT("IA_Grenade"), false);
	Killstreak = MakeAction(TEXT("IA_Killstreak"), false);
	Interact = MakeAction(TEXT("IA_Interact"), false);
	Scoreboard = MakeAction(TEXT("IA_Scoreboard"), false);
	Pause = MakeAction(TEXT("IA_Pause"), false);

	MenuUp = MakeAction(TEXT("IA_MenuUp"), false);
	MenuDown = MakeAction(TEXT("IA_MenuDown"), false);
	MenuLeft = MakeAction(TEXT("IA_MenuLeft"), false);
	MenuRight = MakeAction(TEXT("IA_MenuRight"), false);
	MenuConfirm = MakeAction(TEXT("IA_MenuConfirm"), false);
	MenuBack = MakeAction(TEXT("IA_MenuBack"), false);
	MenuAlt = MakeAction(TEXT("IA_MenuAlt"), false);

	UInputMappingContext* G = GameplayContext;

	// Movement: WASD builds a 2D vector (X = right, Y = forward).
	Map(G, Move, EKeys::W, false, true);
	Map(G, Move, EKeys::S, true, true);
	Map(G, Move, EKeys::A, true);
	Map(G, Move, EKeys::D);
	Map(G, Move, EKeys::Gamepad_Left2D, false, false, 0.2f);

	Map(G, LookMouse, EKeys::Mouse2D);
	Map(G, LookStick, EKeys::Gamepad_Right2D, false, false, 0.15f);

	Map(G, Jump, EKeys::SpaceBar);
	Map(G, Jump, EKeys::Gamepad_FaceButton_Bottom);
	Map(G, Crouch, EKeys::C);
	Map(G, Crouch, EKeys::LeftControl);
	Map(G, Crouch, EKeys::Gamepad_FaceButton_Right);
	Map(G, Sprint, EKeys::LeftShift);
	Map(G, Sprint, EKeys::Gamepad_LeftThumbstick);
	Map(G, Fire, EKeys::LeftMouseButton);
	Map(G, Fire, EKeys::Gamepad_RightTrigger);
	Map(G, Aim, EKeys::RightMouseButton);
	Map(G, Aim, EKeys::Gamepad_LeftTrigger);
	Map(G, Reload, EKeys::R);
	Map(G, Reload, EKeys::Gamepad_FaceButton_Left);
	Map(G, SwitchWeapon, EKeys::MouseScrollUp);
	Map(G, SwitchWeapon, EKeys::MouseScrollDown);
	Map(G, SwitchWeapon, EKeys::Q);
	Map(G, SwitchWeapon, EKeys::Gamepad_FaceButton_Top);
	Map(G, Weapon1, EKeys::One);
	Map(G, Weapon2, EKeys::Two);
	Map(G, Melee, EKeys::V);
	Map(G, Melee, EKeys::Gamepad_RightThumbstick);
	Map(G, Grenade, EKeys::G);
	Map(G, Grenade, EKeys::Gamepad_RightShoulder);
	Map(G, Killstreak, EKeys::Four);
	Map(G, Killstreak, EKeys::Gamepad_DPad_Right);
	Map(G, Interact, EKeys::F);
	Map(G, Interact, EKeys::E);
	Map(G, Interact, EKeys::Gamepad_DPad_Down);
	Map(G, Scoreboard, EKeys::Tab);
	Map(G, Scoreboard, EKeys::Gamepad_Special_Left);
	Map(G, Pause, EKeys::Escape);
	Map(G, Pause, EKeys::P);
	Map(G, Pause, EKeys::Gamepad_Special_Right);

	UInputMappingContext* M = MenuContext;
	Map(M, MenuUp, EKeys::Up);
	Map(M, MenuUp, EKeys::W);
	Map(M, MenuUp, EKeys::Gamepad_DPad_Up);
	Map(M, MenuUp, EKeys::Gamepad_LeftStick_Up);
	Map(M, MenuDown, EKeys::Down);
	Map(M, MenuDown, EKeys::S);
	Map(M, MenuDown, EKeys::Gamepad_DPad_Down);
	Map(M, MenuDown, EKeys::Gamepad_LeftStick_Down);
	Map(M, MenuLeft, EKeys::Left);
	Map(M, MenuLeft, EKeys::A);
	Map(M, MenuLeft, EKeys::Gamepad_DPad_Left);
	Map(M, MenuLeft, EKeys::Gamepad_LeftStick_Left);
	Map(M, MenuRight, EKeys::Right);
	Map(M, MenuRight, EKeys::D);
	Map(M, MenuRight, EKeys::Gamepad_DPad_Right);
	Map(M, MenuRight, EKeys::Gamepad_LeftStick_Right);
	Map(M, MenuConfirm, EKeys::Enter);
	Map(M, MenuConfirm, EKeys::SpaceBar);
	Map(M, MenuConfirm, EKeys::Gamepad_FaceButton_Bottom);
	Map(M, MenuBack, EKeys::Escape);
	Map(M, MenuBack, EKeys::BackSpace);
	Map(M, MenuBack, EKeys::Gamepad_FaceButton_Right);
	Map(M, MenuAlt, EKeys::R);
	Map(M, MenuAlt, EKeys::Gamepad_FaceButton_Top);
}
