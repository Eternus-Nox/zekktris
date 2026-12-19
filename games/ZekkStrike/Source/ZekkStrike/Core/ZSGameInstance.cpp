#include "Core/ZSGameInstance.h"
#include "Weapons/ZSWeaponData.h"
#include "Online/ZSSessionSubsystem.h"
#include "Kismet/GameplayStatics.h"
#include "Engine/Engine.h"

void UZSGameInstance::Init()
{
	Super::Init();
	Load();
	if (GEngine)
	{
		GEngine->OnNetworkFailure().AddUObject(this, &UZSGameInstance::HandleNetworkFailure);
		GEngine->OnTravelFailure().AddUObject(this, &UZSGameInstance::HandleTravelFailure);
	}
}

void UZSGameInstance::HandleNetworkFailure(UWorld* World, UNetDriver* NetDriver, ENetworkFailure::Type FailureType, const FString& ErrorString)
{
	// Listen-server games end when the host leaves (Unreal has no built-in host migration);
	// the engine drops us back to the default map, which is the menu.
	PendingMenuMessage = FailureType == ENetworkFailure::ConnectionLost || FailureType == ENetworkFailure::ConnectionTimeout
		? TEXT("Lost connection to the host")
		: FString::Printf(TEXT("Network error: %s"), *ErrorString);
	if (UZSSessionSubsystem* Sessions = GetSubsystem<UZSSessionSubsystem>())
	{
		Sessions->LeaveSession();
	}
}

void UZSGameInstance::HandleTravelFailure(UWorld* World, ETravelFailure::Type FailureType, const FString& ErrorString)
{
	PendingMenuMessage = FString::Printf(TEXT("Could not join: %s"), *ErrorString);
	if (UZSSessionSubsystem* Sessions = GetSubsystem<UZSSessionSubsystem>())
	{
		Sessions->LeaveSession();
	}
}

void UZSGameInstance::Load()
{
	if (UZSSaveGame* SaveGame = Cast<UZSSaveGame>(UGameplayStatics::LoadGameFromSlot(SaveSlot, 0)))
	{
		Loadouts = SaveGame->Loadouts;
		SelectedClass = SaveGame->SelectedClass;
		Match = SaveGame->Match;
		User = SaveGame->User;
	}

	// Make sure there are always three valid classes.
	Loadouts.SetNum(ZS_NUM_CLASSES);
	for (int32 Index = 0; Index < ZS_NUM_CLASSES; ++Index)
	{
		FZSLoadout& L = Loadouts[Index];
		if (L.Primary.WeaponId.IsNone() || !ZSWeaponDB::FindWeapon(L.Primary.WeaponId))
		{
			L = ZSWeaponDB::DefaultLoadout(Index);
		}
		L.Primary = ZSWeaponDB::Sanitize(L.Primary, false);
		L.Secondary = ZSWeaponDB::Sanitize(L.Secondary, true);
		if (L.Name.IsEmpty())
		{
			L.Name = FString::Printf(TEXT("Class %d"), Index + 1);
		}
	}
	SelectedClass = FMath::Clamp(SelectedClass, 0, ZS_NUM_CLASSES - 1);
	Match.LobbySize = FMath::Clamp(Match.LobbySize, 2, 24);
	User.FieldOfView = FMath::Clamp(User.FieldOfView, 70.f, 120.f);
	if (User.PlayerName.IsEmpty())
	{
		User.PlayerName = TEXT("Player");
	}
}

void UZSGameInstance::Save()
{
	UZSSaveGame* SaveGame = Cast<UZSSaveGame>(UGameplayStatics::CreateSaveGameObject(UZSSaveGame::StaticClass()));
	SaveGame->Loadouts = Loadouts;
	SaveGame->SelectedClass = SelectedClass;
	SaveGame->Match = Match;
	SaveGame->User = User;
	UGameplayStatics::SaveGameToSlot(SaveGame, SaveSlot, 0);
}

const FZSLoadout& UZSGameInstance::GetActiveLoadout() const
{
	return Loadouts[FMath::Clamp(SelectedClass, 0, Loadouts.Num() - 1)];
}

FString UZSGameInstance::BuildMatchOptions(const FZSMatchSettings& Settings, int32 Seed)
{
	return FString::Printf(TEXT("game=%s?seed=%d?size=%d?lobby=%d?diff=%d"),
		*ZS::ModeAlias(Settings.Mode), Seed, static_cast<int32>(Settings.MapSize), Settings.LobbySize, Settings.BotDifficulty);
}

void UZSGameInstance::StartLocalMatch()
{
	Save();
	const int32 Seed = Match.Seed != 0 ? Match.Seed : FMath::RandRange(1, 999999);
	UGameplayStatics::OpenLevel(this, FName(MatchMap), true, BuildMatchOptions(Match, Seed));
}

void UZSGameInstance::StartOnlineMatch()
{
	Save();
	if (UZSSessionSubsystem* Sessions = GetSubsystem<UZSSessionSubsystem>())
	{
		Sessions->QuickPlay(Match);
	}
}

void UZSGameInstance::ReturnToMenu()
{
	if (UZSSessionSubsystem* Sessions = GetSubsystem<UZSSessionSubsystem>())
	{
		Sessions->LeaveSession();
	}
	UGameplayStatics::OpenLevel(this, FName(MatchMap), true, TEXT("game=menu"));
}
