#pragma once

#include "CoreMinimal.h"
#include "Game/ZSGameMode.h"
#include "ZSGameModes.generated.h"

class AZSFlag;

/** Free For All: everyone for themselves, first to 30 kills. */
UCLASS()
class AZSGameMode_FFA : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_FFA();
};

/** Team Deathmatch: two teams, first to 75 kills. */
UCLASS()
class AZSGameMode_TDM : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_TDM();

protected:
	virtual int32 GetSpawnEnd(AController* Controller) const override;
};

/** Duos: many teams of two, first duo to 30 kills. */
UCLASS()
class AZSGameMode_Duos : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_Duos();
};

/** Capture the Flag: grab the enemy flag and bring it to yours. First to 3. */
UCLASS()
class AZSGameMode_CTF : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_CTF();

	virtual FZSBotGoal GetBotGoal(AZSBotController* Bot) const override;
	AZSFlag* GetFlag(int32 Team) const;

protected:
	virtual void SetupObjectives() override;
	virtual void TickObjectives(float DeltaSeconds) override;
	virtual void OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer) override;
	virtual float GetRespawnDelay(AController* Controller) const override { return 5.f; }
	virtual int32 GetSpawnEnd(AController* Controller) const override { return GetTeamOf(Controller); }
	virtual bool ScoresTeamKills() const override { return false; }

	AZSFlag* FlagCarriedBy(const AZSCharacter* Character) const;
	FVector GroundUnder(const FVector& Location) const;

	UPROPERTY()
	TArray<TObjectPtr<AZSFlag>> Flags;
};
