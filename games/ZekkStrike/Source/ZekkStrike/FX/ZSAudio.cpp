#include "FX/ZSAudio.h"
#include "Sound/SoundWaveProcedural.h"
#include "Sound/SoundAttenuation.h"
#include "Components/AudioComponent.h"
#include "Kismet/GameplayStatics.h"
#include "Engine/World.h"
#include "Engine/Engine.h"
#include "TimerManager.h"
#include "HAL/IConsoleManager.h"
#include "UObject/StrongObjectPtr.h"

static TAutoConsoleVariable<int32> CVarZSAudio(TEXT("zs.Audio"), 1, TEXT("Enable ZekkStrike synthesised sounds (0/1)."));
static TAutoConsoleVariable<float> CVarZSVolume(TEXT("zs.Volume"), 0.8f, TEXT("ZekkStrike master volume."));

namespace
{
	constexpr int32 SampleRate = 22050;

	enum ESoundKey : int32
	{
		Shot_Rifle = 0,
		Shot_SMG,
		Shot_LMG,
		Shot_Sniper,
		Shot_Shotgun,
		Shot_Pistol,
		Shot_Suppressed,
		Hit_Body,
		Hit_Head,
		Hit_Kill,
		Explosion,
		Reload,
		DryFire,
		UI_Move,
		UI_Confirm,
		Tone_Good,
		Tone_Bad
	};

	struct FSynth
	{
		TArray<int16> Samples;
		FRandomStream Rng{ 7331 };

		explicit FSynth(float Seconds) { Samples.SetNumZeroed(FMath::CeilToInt(Seconds * SampleRate)); }

		float Time(int32 Index) const { return static_cast<float>(Index) / SampleRate; }

		/** Adds filtered noise with an exponential decay. */
		void Noise(float Start, float Gain, float Decay, float LowPass)
		{
			float State = 0.f;
			const float Alpha = FMath::Clamp(LowPass, 0.01f, 1.f);
			const int32 First = FMath::FloorToInt(Start * SampleRate);
			for (int32 I = First; I < Samples.Num(); ++I)
			{
				const float T = Time(I - First);
				State += Alpha * (Rng.FRandRange(-1.f, 1.f) - State);
				Add(I, State * Gain * FMath::Exp(-T / Decay));
			}
		}

		/** Adds a decaying sine with an optional pitch drop. */
		void Tone(float Start, float Freq, float EndFreq, float Gain, float Decay)
		{
			float Phase = 0.f;
			const int32 First = FMath::FloorToInt(Start * SampleRate);
			for (int32 I = First; I < Samples.Num(); ++I)
			{
				const float T = Time(I - First);
				const float F = FMath::Lerp(Freq, EndFreq, FMath::Clamp(T / (Decay * 3.f), 0.f, 1.f));
				Phase += 2.f * PI * F / SampleRate;
				Add(I, FMath::Sin(Phase) * Gain * FMath::Exp(-T / Decay));
			}
		}

		void Add(int32 Index, float Value)
		{
			const int32 Mixed = Samples[Index] + FMath::RoundToInt(Value * 32767.f);
			Samples[Index] = static_cast<int16>(FMath::Clamp(Mixed, -32767, 32767));
		}

		TArray<uint8> Bytes() const
		{
			TArray<uint8> Out;
			Out.SetNumUninitialized(Samples.Num() * sizeof(int16));
			FMemory::Memcpy(Out.GetData(), Samples.GetData(), Out.Num());
			return Out;
		}
	};

	TArray<uint8> Generate(int32 Key)
	{
		switch (Key)
		{
		case Shot_Rifle:     { FSynth S(0.45f); S.Noise(0, 0.9f, 0.035f, 0.9f); S.Tone(0, 110, 55, 0.6f, 0.05f); S.Noise(0.01f, 0.35f, 0.14f, 0.15f); return S.Bytes(); }
		case Shot_SMG:       { FSynth S(0.30f); S.Noise(0, 0.8f, 0.025f, 0.95f); S.Tone(0, 140, 80, 0.4f, 0.035f); S.Noise(0.01f, 0.25f, 0.09f, 0.2f); return S.Bytes(); }
		case Shot_LMG:       { FSynth S(0.50f); S.Noise(0, 0.95f, 0.04f, 0.8f); S.Tone(0, 90, 45, 0.7f, 0.06f); S.Noise(0.01f, 0.4f, 0.16f, 0.12f); return S.Bytes(); }
		case Shot_Sniper:    { FSynth S(1.20f); S.Noise(0, 1.f, 0.05f, 0.85f); S.Tone(0, 70, 35, 0.9f, 0.09f); S.Noise(0.02f, 0.5f, 0.4f, 0.06f); return S.Bytes(); }
		case Shot_Shotgun:   { FSynth S(0.80f); S.Noise(0, 1.f, 0.06f, 0.6f); S.Tone(0, 65, 30, 0.9f, 0.08f); S.Noise(0.02f, 0.45f, 0.25f, 0.08f); return S.Bytes(); }
		case Shot_Pistol:    { FSynth S(0.30f); S.Noise(0, 0.8f, 0.025f, 0.9f); S.Tone(0, 160, 90, 0.4f, 0.03f); S.Noise(0.01f, 0.2f, 0.08f, 0.2f); return S.Bytes(); }
		case Shot_Suppressed:{ FSynth S(0.25f); S.Noise(0, 0.45f, 0.03f, 0.12f); S.Tone(0, 200, 120, 0.2f, 0.02f); return S.Bytes(); }
		case Hit_Body:       { FSynth S(0.08f); S.Tone(0, 2400, 2200, 0.35f, 0.018f); S.Noise(0, 0.15f, 0.01f, 0.9f); return S.Bytes(); }
		case Hit_Head:       { FSynth S(0.25f); S.Tone(0, 1800, 1800, 0.35f, 0.06f); S.Tone(0, 3600, 3600, 0.15f, 0.04f); return S.Bytes(); }
		case Hit_Kill:       { FSynth S(0.35f); S.Tone(0, 1400, 1400, 0.3f, 0.05f); S.Tone(0.08f, 2100, 2100, 0.3f, 0.08f); return S.Bytes(); }
		case Explosion:      { FSynth S(1.80f); S.Noise(0, 1.f, 0.12f, 0.5f); S.Tone(0, 55, 25, 1.f, 0.25f); S.Noise(0.03f, 0.6f, 0.6f, 0.04f); return S.Bytes(); }
		case Reload:         { FSynth S(0.70f); S.Noise(0, 0.4f, 0.01f, 0.9f); S.Tone(0, 900, 700, 0.15f, 0.015f); S.Noise(0.45f, 0.5f, 0.012f, 0.9f); S.Tone(0.45f, 1200, 900, 0.2f, 0.02f); return S.Bytes(); }
		case DryFire:        { FSynth S(0.06f); S.Noise(0, 0.3f, 0.006f, 0.9f); S.Tone(0, 1500, 1200, 0.15f, 0.01f); return S.Bytes(); }
		case UI_Move:        { FSynth S(0.05f); S.Tone(0, 900, 900, 0.18f, 0.012f); return S.Bytes(); }
		case UI_Confirm:     { FSynth S(0.15f); S.Tone(0, 700, 700, 0.2f, 0.03f); S.Tone(0.05f, 1050, 1050, 0.2f, 0.04f); return S.Bytes(); }
		case Tone_Good:      { FSynth S(0.60f); S.Tone(0, 523, 523, 0.25f, 0.12f); S.Tone(0.12f, 659, 659, 0.25f, 0.12f); S.Tone(0.24f, 784, 784, 0.25f, 0.18f); return S.Bytes(); }
		case Tone_Bad:       { FSynth S(0.60f); S.Tone(0, 392, 392, 0.25f, 0.12f); S.Tone(0.15f, 311, 311, 0.25f, 0.2f); return S.Bytes(); }
		default:             { FSynth S(0.05f); return S.Bytes(); }
		}
	}

	const TArray<uint8>& Samples(int32 Key)
	{
		static TMap<int32, TArray<uint8>> Cache;
		if (const TArray<uint8>* Found = Cache.Find(Key))
		{
			return *Found;
		}
		return Cache.Add(Key, Generate(Key));
	}

	USoundAttenuation* Attenuation(float Falloff)
	{
		static TMap<int32, TStrongObjectPtr<USoundAttenuation>> Cache;
		const int32 Key = FMath::RoundToInt(Falloff);
		if (TStrongObjectPtr<USoundAttenuation>* Found = Cache.Find(Key))
		{
			return Found->Get();
		}
		USoundAttenuation* Settings = NewObject<USoundAttenuation>(GetTransientPackage());
		Settings->Attenuation.bAttenuate = true;
		Settings->Attenuation.bSpatialize = true;
		Settings->Attenuation.AttenuationShapeExtents = FVector(300.f, 0.f, 0.f);
		Settings->Attenuation.FalloffDistance = Falloff;
		Cache.Add(Key, TStrongObjectPtr<USoundAttenuation>(Settings));
		return Settings;
	}

	void Play(const UObject* WorldContext, int32 Key, const FVector* Location, float Volume, float Falloff = 8000.f)
	{
		if (CVarZSAudio.GetValueOnGameThread() == 0 || !WorldContext || !GEngine)
		{
			return;
		}
		UWorld* World = GEngine->GetWorldFromContextObject(WorldContext, EGetWorldErrorMode::ReturnNull);
		if (!World || World->GetNetMode() == NM_DedicatedServer)
		{
			return;
		}
		const TArray<uint8>& PCM = Samples(Key);
		const float Duration = static_cast<float>(PCM.Num() / 2) / SampleRate;

		USoundWaveProcedural* Wave = NewObject<USoundWaveProcedural>(GetTransientPackage());
		Wave->SetSampleRate(SampleRate);
		Wave->NumChannels = 1;
		Wave->Duration = Duration;
		Wave->SoundGroup = SOUNDGROUP_Default;
		Wave->bLooping = false;
		Wave->QueueAudio(PCM.GetData(), PCM.Num());

		const float Pitch = FMath::FRandRange(0.94f, 1.06f);
		const float FinalVolume = Volume * CVarZSVolume.GetValueOnGameThread();
		UAudioComponent* Component = Location
			? UGameplayStatics::SpawnSoundAtLocation(World, Wave, *Location, FRotator::ZeroRotator, FinalVolume, Pitch, 0.f, Attenuation(Falloff))
			: UGameplayStatics::SpawnSound2D(World, Wave, FinalVolume, Pitch);

		if (Component)
		{
			// Procedural waves can idle instead of ending; stop them explicitly.
			FTimerHandle Handle;
			TWeakObjectPtr<UAudioComponent> Weak(Component);
			World->GetTimerManager().SetTimer(Handle, FTimerDelegate::CreateLambda([Weak]()
			{
				if (UAudioComponent* AC = Weak.Get())
				{
					AC->Stop();
				}
			}), Duration / Pitch + 0.05f, false);
		}
	}
}

namespace ZSAudio
{
	void PlayShot(const UObject* WorldContext, const FVector& Location, EZSWeaponClass Class, bool bSuppressed, bool bLocalPlayer)
	{
		int32 Key = Shot_Rifle;
		switch (Class)
		{
		case EZSWeaponClass::SMG:      Key = Shot_SMG; break;
		case EZSWeaponClass::LMG:      Key = Shot_LMG; break;
		case EZSWeaponClass::Sniper:
		case EZSWeaponClass::Marksman: Key = Shot_Sniper; break;
		case EZSWeaponClass::Shotgun:
		case EZSWeaponClass::Launcher: Key = Shot_Shotgun; break;
		case EZSWeaponClass::Pistol:   Key = Shot_Pistol; break;
		default: break;
		}
		if (bSuppressed)
		{
			Key = Shot_Suppressed;
		}
		const float Volume = bSuppressed ? 0.5f : 0.75f;
		if (bLocalPlayer)
		{
			Play(WorldContext, Key, nullptr, Volume);
		}
		else
		{
			Play(WorldContext, Key, &Location, Volume, bSuppressed ? 2500.f : 12000.f);
		}
	}

	void PlayHitMarker(const UObject* WorldContext, bool bHeadshot, bool bKill)
	{
		Play(WorldContext, bKill ? Hit_Kill : (bHeadshot ? Hit_Head : Hit_Body), nullptr, 0.7f);
	}

	void PlayExplosion(const UObject* WorldContext, const FVector& Location)
	{
		Play(WorldContext, Explosion, &Location, 1.f, 15000.f);
	}

	void PlayReload(const UObject* WorldContext, const FVector& Location, bool bLocalPlayer)
	{
		Play(WorldContext, Reload, bLocalPlayer ? nullptr : &Location, 0.5f, 1500.f);
	}

	void PlayDryFire(const UObject* WorldContext)
	{
		Play(WorldContext, DryFire, nullptr, 0.5f);
	}

	void PlayUI(const UObject* WorldContext, bool bConfirm)
	{
		Play(WorldContext, bConfirm ? UI_Confirm : UI_Move, nullptr, 0.6f);
	}

	void PlayAnnouncerTone(const UObject* WorldContext, bool bGood)
	{
		Play(WorldContext, bGood ? Tone_Good : Tone_Bad, nullptr, 0.6f);
	}
}
