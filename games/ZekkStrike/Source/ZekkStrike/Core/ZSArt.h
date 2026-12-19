#pragma once

#include "CoreMinimal.h"
#include "Subsystems/GameInstanceSubsystem.h"
#include "Core/ZSTypes.h"
#include "ZSArt.generated.h"

class UStaticMesh;
class UMaterialInterface;
class UMaterialInstanceDynamic;
class UStaticMeshComponent;
class USceneComponent;

/**
 * Central place for the game's "art": the engine's basic shapes plus one colored
 * material instance per color. Everything visual in the game (weapons, characters,
 * the generated maps) is assembled from these, so the project needs no imported assets.
 * Swap these out for real meshes later without touching gameplay code.
 */
UCLASS()
class UZSArt : public UGameInstanceSubsystem
{
	GENERATED_BODY()

public:
	virtual void Initialize(FSubsystemCollectionBase& Collection) override;

	static UZSArt* Get(const UObject* WorldContext);

	UStaticMesh* GetMesh(EZSShape Shape) const;
	UMaterialInterface* GetColor(const FLinearColor& Color);

	/** Creates, registers and attaches a colored primitive sized in centimetres. */
	UStaticMeshComponent* MakePart(AActor* Owner, USceneComponent* Parent, EZSShape Shape, const FVector& Location,
		const FVector& SizeCm, const FRotator& Rotation, const FLinearColor& Color);

	/** Same as MakePart, but stretches a cylinder between two points (relative to Parent). */
	UStaticMeshComponent* MakeLimb(AActor* Owner, USceneComponent* Parent, const FVector& From, const FVector& To,
		float Diameter, const FLinearColor& Color);

private:
	UPROPERTY()
	TArray<TObjectPtr<UStaticMesh>> Meshes;

	UPROPERTY()
	TObjectPtr<UMaterialInterface> BaseMaterial;

	UPROPERTY()
	TMap<uint32, TObjectPtr<UMaterialInstanceDynamic>> ColorCache;
};
