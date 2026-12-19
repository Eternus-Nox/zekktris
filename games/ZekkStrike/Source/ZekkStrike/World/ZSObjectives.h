#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "ZSObjectives.generated.h"

class AZSCharacter;
class UTextRenderComponent;
class UPointLightComponent;
class UStaticMeshComponent;

UENUM()
enum class EZSFlagState : uint8
{
	Home,
	Carried,
	Dropped
};

/**
 * Capture the Flag flag. The game mode drives all of the rules; this actor only keeps
 * replicated state and draws itself (a chunky team-coloured banner and a base ring).
 */
UCLASS()
class AZSFlag : public AActor
{
	GENERATED_BODY()

public:
	AZSFlag();

	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	void Init(int32 InTeam, const FVector& InHome);
	void PickUp(AZSCharacter* NewCarrier);
	void Drop(const FVector& Where);
	void ReturnHome();

	int32 GetTeam() const { return Team; }
	EZSFlagState GetState() const { return State; }
	AZSCharacter* GetCarrier() const { return Carrier; }
	FVector GetHomeLocation() const { return HomeLocation; }
	float GetDroppedTime() const { return DroppedTime; }
	/** Where the flag is right now (carrier, ground or stand). */
	FVector GetFlagLocation() const;

protected:
	UFUNCTION()
	void OnRep_Visuals();

	UPROPERTY(ReplicatedUsing = OnRep_Visuals)
	int32 Team = 0;

	UPROPERTY(ReplicatedUsing = OnRep_Visuals)
	EZSFlagState State = EZSFlagState::Home;

	UPROPERTY(ReplicatedUsing = OnRep_Visuals)
	TObjectPtr<AZSCharacter> Carrier;

	UPROPERTY(ReplicatedUsing = OnRep_Visuals)
	FVector_NetQuantize HomeLocation;

	UPROPERTY(ReplicatedUsing = OnRep_Visuals)
	FVector_NetQuantize DropLocation;

	float DroppedTime = 0.f;

	UPROPERTY()
	TObjectPtr<USceneComponent> FlagRoot;

	UPROPERTY()
	TObjectPtr<USceneComponent> StandRoot;

	bool bBuilt = false;
	int32 BuiltTeam = -1;
	void BuildVisuals();
};

/** Search & Destroy bomb site marker (A / B). */
UCLASS()
class AZSBombSite : public AActor
{
	GENERATED_BODY()

public:
	AZSBombSite();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;
	virtual void Tick(float DeltaSeconds) override;

	void Init(int32 InIndex);
	int32 GetSiteIndex() const { return SiteIndex; }
	FString GetSiteName() const { return SiteIndex == 0 ? TEXT("A") : TEXT("B"); }

	static constexpr float PlantRadius = 360.f;

protected:
	UFUNCTION()
	void OnRep_SiteIndex();

	UPROPERTY(ReplicatedUsing = OnRep_SiteIndex)
	int32 SiteIndex = 0;

	UPROPERTY()
	TObjectPtr<UTextRenderComponent> Letter;

	bool bBuilt = false;
};

UENUM()
enum class EZSBombState : uint8
{
	Carried,
	Dropped,
	Planted,
	Defused,
	Exploded
};

/** The Search & Destroy bomb. */
UCLASS()
class AZSBomb : public AActor
{
	GENERATED_BODY()

public:
	AZSBomb();

	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	void GiveTo(AZSCharacter* NewCarrier);
	void Drop(const FVector& Where);
	void Plant(const FVector& Where, int32 Site, float ExplodeAt);
	void SetDefused();
	void SetExploded();

	EZSBombState GetState() const { return State; }
	AZSCharacter* GetCarrier() const { return Carrier; }
	int32 GetPlantedSite() const { return PlantedSite; }
	FVector GetBombLocation() const;
	float GetExplodeTime() const { return ExplodeTime; }

protected:
	UFUNCTION()
	void OnRep_State();

	UPROPERTY(ReplicatedUsing = OnRep_State)
	EZSBombState State = EZSBombState::Dropped;

	UPROPERTY(ReplicatedUsing = OnRep_State)
	TObjectPtr<AZSCharacter> Carrier;

	UPROPERTY(ReplicatedUsing = OnRep_State)
	FVector_NetQuantize RestLocation;

	UPROPERTY(Replicated)
	int32 PlantedSite = -1;

	/** Server world time of detonation. */
	UPROPERTY(Replicated)
	float ExplodeTime = 0.f;

	UPROPERTY()
	TObjectPtr<USceneComponent> Visual;

	UPROPERTY()
	TObjectPtr<UStaticMeshComponent> Beacon;

	UPROPERTY()
	TObjectPtr<UPointLightComponent> Light;

	float NextBeep = 0.f;
	bool bExplosionShown = false;
};

/**
 * Kill Confirmed dog tag, dropped where a player died. The killer's team grabs it to
 * score the kill; the victim's team grabs it to deny it. Coloured like the victim.
 */
UCLASS()
class AZSDogTag : public AActor
{
	GENERATED_BODY()

public:
	AZSDogTag();

	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;
	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	/** Server, right after spawning. */
	void Init(int32 InVictimTeam, int32 InKillerTeam, AController* InKiller);
	/** Server: picked up; plays the pickup effect everywhere and goes away. */
	void Collect();

	int32 GetVictimTeam() const { return VictimTeam; }
	int32 GetKillerTeam() const { return KillerTeam; }
	AController* GetKiller() const { return Killer.Get(); }
	bool IsCollected() const { return bCollected; }
	float GetSpawnTime() const { return SpawnTime; }

	static constexpr float PickupRadius = 130.f;
	static constexpr float Lifetime = 30.f;

protected:
	UFUNCTION()
	void OnRep_Collected();

	UPROPERTY(Replicated)
	int32 VictimTeam = -1;

	UPROPERTY(Replicated)
	int32 KillerTeam = -1;

	UPROPERTY(ReplicatedUsing = OnRep_Collected)
	bool bCollected = false;

	UPROPERTY()
	TObjectPtr<USceneComponent> Spinner;

	TWeakObjectPtr<AController> Killer;
	float SpawnTime = 0.f;
};
