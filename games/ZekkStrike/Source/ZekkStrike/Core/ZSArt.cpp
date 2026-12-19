#include "Core/ZSArt.h"
#include "ZekkStrike.h"
#include "Engine/StaticMesh.h"
#include "Engine/World.h"
#include "Engine/Engine.h"
#include "Engine/GameInstance.h"
#include "Engine/CollisionProfile.h"
#include "Components/StaticMeshComponent.h"
#include "Materials/MaterialInterface.h"
#include "Materials/MaterialInstanceDynamic.h"

void UZSArt::Initialize(FSubsystemCollectionBase& Collection)
{
	Super::Initialize(Collection);

	static const TCHAR* Paths[] = {
		TEXT("/Engine/BasicShapes/Cube.Cube"),
		TEXT("/Engine/BasicShapes/Cylinder.Cylinder"),
		TEXT("/Engine/BasicShapes/Sphere.Sphere"),
		TEXT("/Engine/BasicShapes/Cone.Cone"),
	};
	for (const TCHAR* Path : Paths)
	{
		UStaticMesh* Mesh = LoadObject<UStaticMesh>(nullptr, Path);
		if (!Mesh)
		{
			UE_LOG(LogZekk, Error, TEXT("Missing engine mesh %s"), Path);
		}
		Meshes.Add(Mesh);
	}

	BaseMaterial = LoadObject<UMaterialInterface>(nullptr, TEXT("/Engine/BasicShapes/BasicShapeMaterial.BasicShapeMaterial"));
	if (!BaseMaterial)
	{
		UE_LOG(LogZekk, Error, TEXT("Missing /Engine/BasicShapes/BasicShapeMaterial"));
	}
}

UZSArt* UZSArt::Get(const UObject* WorldContext)
{
	if (!WorldContext || !GEngine)
	{
		return nullptr;
	}
	const UWorld* World = GEngine->GetWorldFromContextObject(WorldContext, EGetWorldErrorMode::ReturnNull);
	UGameInstance* GameInstance = World ? World->GetGameInstance() : nullptr;
	return GameInstance ? GameInstance->GetSubsystem<UZSArt>() : nullptr;
}

UStaticMesh* UZSArt::GetMesh(EZSShape Shape) const
{
	const int32 Index = static_cast<int32>(Shape);
	return Meshes.IsValidIndex(Index) ? Meshes[Index].Get() : nullptr;
}

UMaterialInterface* UZSArt::GetColor(const FLinearColor& Color)
{
	if (!BaseMaterial)
	{
		return nullptr;
	}
	const uint32 Key = Color.ToFColor(true).DWColor();
	if (TObjectPtr<UMaterialInstanceDynamic>* Found = ColorCache.Find(Key))
	{
		return Found->Get();
	}
	UMaterialInstanceDynamic* Material = UMaterialInstanceDynamic::Create(BaseMaterial, this);
	Material->SetVectorParameterValue(TEXT("Color"), Color);
	ColorCache.Add(Key, Material);
	return Material;
}

UStaticMeshComponent* UZSArt::MakePart(AActor* Owner, USceneComponent* Parent, EZSShape Shape, const FVector& Location,
	const FVector& SizeCm, const FRotator& Rotation, const FLinearColor& Color)
{
	UStaticMeshComponent* Part = NewObject<UStaticMeshComponent>(Owner);
	Part->SetMobility(EComponentMobility::Movable);
	Part->SetStaticMesh(GetMesh(Shape));
	Part->SetMaterial(0, GetColor(Color));
	Part->SetCollisionProfileName(UCollisionProfile::NoCollision_ProfileName);
	Part->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	Part->SetGenerateOverlapEvents(false);
	Part->SetCanEverAffectNavigation(false);
	Part->bReceivesDecals = false;
	if (Parent)
	{
		Part->SetupAttachment(Parent);
	}
	Part->SetRelativeLocation(Location);
	Part->SetRelativeRotation(Rotation);
	Part->SetRelativeScale3D(SizeCm / 100.f);
	Part->RegisterComponent();
	return Part;
}

UStaticMeshComponent* UZSArt::MakeLimb(AActor* Owner, USceneComponent* Parent, const FVector& From, const FVector& To,
	float Diameter, const FLinearColor& Color)
{
	const FVector Delta = To - From;
	const float Length = FMath::Max(Delta.Size(), 1.f);
	const FRotator Rotation = FRotationMatrix::MakeFromZ(Delta.GetSafeNormal()).Rotator();
	return MakePart(Owner, Parent, EZSShape::Cylinder, (From + To) * 0.5f, FVector(Diameter, Diameter, Length), Rotation, Color);
}
