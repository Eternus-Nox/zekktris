#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameModeBase.h"
#include "GameFramework/Actor.h"
#include "ZSMenuGameMode.generated.h"

class UCameraComponent;
class UProceduralMeshComponent;
class AZSWeapon;
struct FZSWeaponBuild;

/** Front end: no pawn, just the menu controller, the menu HUD and a little scenic stage. */
UCLASS()
class AZSMenuGameMode : public AGameModeBase
{
	GENERATED_BODY()

public:
	AZSMenuGameMode();
	virtual void RestartPlayer(AController* NewPlayer) override {}
};

/** The backdrop behind the menu: a sunny low-poly island with a gun on a turntable. */
UCLASS()
class AZSMenuStage : public AActor
{
	GENERATED_BODY()

public:
	AZSMenuStage();

	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;

	void ShowWeapon(const FZSWeaponBuild& Build);
	void HideWeapon();

	UPROPERTY(VisibleAnywhere)
	TObjectPtr<UCameraComponent> Camera;

private:
	void BuildScenery();

	UPROPERTY()
	TObjectPtr<UProceduralMeshComponent> Scenery;

	UPROPERTY()
	TObjectPtr<AZSWeapon> PreviewWeapon;

	float Time = 0.f;
};
