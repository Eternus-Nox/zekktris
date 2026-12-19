#include "Player/ZSMovementComponent.h"
#include "Player/ZSCharacter.h"

UZSMovementComponent::UZSMovementComponent()
{
	MaxWalkSpeed = 470.f;
	MaxWalkSpeedCrouched = 230.f;
	MaxAcceleration = 3200.f;
	BrakingDecelerationWalking = 2400.f;
	GroundFriction = 9.f;
	JumpZVelocity = 560.f;
	AirControl = 0.35f;
	GravityScale = 1.f;
	MaxStepHeight = 50.f;
	SetWalkableFloorAngle(46.f);
	CrouchedHalfHeight = 58.f;
	bCanWalkOffLedgesWhenCrouching = true;
	NavAgentProps.bCanCrouch = true;
	NavAgentProps.bCanJump = true;
	bOrientRotationToMovement = false;
}

float UZSMovementComponent::GetMaxSpeed() const
{
	const float Base = Super::GetMaxSpeed();
	const AZSCharacter* Character = Cast<AZSCharacter>(CharacterOwner);
	if (!Character)
	{
		return Base;
	}
	if (Character->IsMovementLocked())
	{
		return 0.f;
	}
	if (MovementMode != MOVE_Walking && MovementMode != MOVE_NavWalking)
	{
		return Base;
	}
	if (Character->IsSliding())
	{
		return Character->GetSlideSpeed();
	}
	const float Mobility = Character->GetWeaponMoveMultiplier();
	if (IsCrouching())
	{
		return MaxWalkSpeedCrouched * Mobility;
	}
	if (Character->IsSprinting())
	{
		return Character->SprintSpeed * Mobility;
	}
	if (Character->IsAiming())
	{
		return MaxWalkSpeed * 0.6f * Mobility;
	}
	return MaxWalkSpeed * Mobility;
}
