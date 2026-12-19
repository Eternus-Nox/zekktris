#pragma once

#include "CoreMinimal.h"
#include "Core/ZSTypes.h"

/**
 * Synthesised placeholder audio. Every sound is generated in code (noise bursts,
 * sine thumps, clicks), so the game has gun feedback without any audio assets.
 * Replace with real SoundCues/MetaSounds when you have them.
 */
namespace ZSAudio
{
	void PlayShot(const UObject* WorldContext, const FVector& Location, EZSWeaponClass Class, bool bSuppressed, bool bLocalPlayer);
	void PlayHitMarker(const UObject* WorldContext, bool bHeadshot, bool bKill);
	void PlayExplosion(const UObject* WorldContext, const FVector& Location);
	void PlayReload(const UObject* WorldContext, const FVector& Location, bool bLocalPlayer);
	void PlayDryFire(const UObject* WorldContext);
	void PlayUI(const UObject* WorldContext, bool bConfirm);
	void PlayAnnouncerTone(const UObject* WorldContext, bool bGood);
}
