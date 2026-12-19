#pragma once

#include "CoreMinimal.h"
#include "Game/ZSGameMode.h"
#include "ZSGameModes.generated.h"

class AZSFlag;
class AZSDogTag;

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

/** Kill Confirmed: a kill only scores when someone on the killer's team grabs the tag. */
UCLASS()
class AZSGameMode_KC : public AZSGameMode_TDM
{
	GENERATED_BODY()

public:
	AZSGameMode_KC();

	virtual FZSBotGoal GetBotGoal(AZSBotController* Bot) const override;

protected:
	virtual void TickObjectives(float DeltaSeconds) override;
	virtual void OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer) override;
	virtual bool ScoresTeamKills() const override { return false; }

	UPROPERTY()
	TArray<TObjectPtr<AZSDogTag>> DogTags;
};

/**
 * Gun Game: everyone starts with the same gun; every kill moves you to the next one on
 * the ladder. A melee kill knocks the victim back a gun. First through the ladder wins.
 */
UCLASS()
class AZSGameMode_GunGame : public AZSGameMode
{
	GENERATED_BODY()

public:
	AZSGameMode_GunGame();

	virtual bool AllowsKillstreaks() const override { return false; }

protected:
	virtual FZSLoadout GetSpawnLoadout(AController* Controller) const override;
	virtual bool UsesSingleWeapon() const override { return true; }
	virtual void OnPlayerDied(AZSCharacter* Victim, AController* VictimController, AController* Killer) override;
	virtual float GetRespawnDelay(AController* Controller) const override { return 2.f; }
	virtual void CheckScoreLimit() override;
	virtual void OnTimeUp() override;

	void Regear(AController* Controller);
};
