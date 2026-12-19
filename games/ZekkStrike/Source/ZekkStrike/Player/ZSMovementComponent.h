#pragma once

#include "CoreMinimal.h"
#include "GameFramework/CharacterMovementComponent.h"
#include "ZSMovementComponent.generated.h"

/** Speed rules: walk / tactical sprint / ADS / crouch / slide, scaled by weapon mobility. */
UCLASS()
class UZSMovementComponent : public UCharacterMovementComponent
{
	GENERATED_BODY()

public:
	UZSMovementComponent();
	virtual float GetMaxSpeed() const override;
};
