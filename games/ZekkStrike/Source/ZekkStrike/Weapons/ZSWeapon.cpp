#include "Weapons/ZSWeapon.h"
#include "Core/ZSArt.h"
#include "Components/StaticMeshComponent.h"
#include "Components/PointLightComponent.h"
#include "Net/UnrealNetwork.h"

AZSWeapon::AZSWeapon()
{
	PrimaryActorTick.bCanEverTick = true;
	PrimaryActorTick.bStartWithTickEnabled = true;
	bReplicates = true;
	SetReplicatingMovement(false);
	bNetUseOwnerRelevancy = true;

	Root = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	RootComponent = Root;

	FirstPersonRoot = CreateDefaultSubobject<USceneComponent>(TEXT("FirstPersonRoot"));
	FirstPersonRoot->SetupAttachment(Root);

	ThirdPersonRoot = CreateDefaultSubobject<USceneComponent>(TEXT("ThirdPersonRoot"));
	ThirdPersonRoot->SetupAttachment(Root);

	FlashLight = CreateDefaultSubobject<UPointLightComponent>(TEXT("FlashLight"));
	FlashLight->SetupAttachment(Root);
	FlashLight->SetIntensity(0.f);
	FlashLight->SetAttenuationRadius(600.f);
	FlashLight->SetLightColor(FLinearColor(1.f, 0.7f, 0.3f));
	FlashLight->SetCastShadows(false);
	FlashLight->SetVisibility(false);
}

void AZSWeapon::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSWeapon, Build);
	// The owning client predicts its own ammo; the server corrects it with ClientSyncAmmo.
	DOREPLIFETIME_CONDITION(AZSWeapon, AmmoInMag, COND_SkipOwner);
	DOREPLIFETIME_CONDITION(AZSWeapon, AmmoReserve, COND_SkipOwner);
}

const FZSWeaponDef& AZSWeapon::GetDef() const
{
	const FZSWeaponDef* Def = ZSWeaponDB::FindWeapon(Build.WeaponId);
	return Def ? *Def : ZSWeaponDB::Weapons()[0];
}

FString AZSWeapon::GetDisplayName() const
{
	return GetDef().Name;
}

void AZSWeapon::SetBuild(const FZSWeaponBuild& InBuild)
{
	Build = InBuild;
	Stats = ZSWeaponDB::ResolveStats(Build);
	RefillAmmo();
	RebuildVisuals();
}

void AZSWeapon::OnRep_Build()
{
	Stats = ZSWeaponDB::ResolveStats(Build);
	if (AmmoInMag == 0 && AmmoReserve == 0)
	{
		RefillAmmo();
	}
	RebuildVisuals();
}

void AZSWeapon::RefillAmmo()
{
	AmmoInMag = Stats.MagSize;
	AmmoReserve = Stats.MagSize * Stats.ReserveMags;
}

void AZSWeapon::FinishReload()
{
	const int32 Needed = Stats.MagSize - AmmoInMag;
	const int32 Taken = FMath::Min(Needed, AmmoReserve);
	AmmoInMag += Taken;
	AmmoReserve -= Taken;
}

void AZSWeapon::AttachToCharacter(USceneComponent* FirstPersonAnchor, USceneComponent* ThirdPersonAnchor,
	const FLinearColor& Sleeve, const FLinearColor& Glove, const FLinearColor& Skin)
{
	SleeveColor = Sleeve;
	GloveColor = Glove;
	SkinColor = Skin;
	bAttached = true;
	if (FirstPersonAnchor)
	{
		FirstPersonRoot->AttachToComponent(FirstPersonAnchor, FAttachmentTransformRules::SnapToTargetNotIncludingScale);
	}
	if (ThirdPersonAnchor)
	{
		ThirdPersonRoot->AttachToComponent(ThirdPersonAnchor, FAttachmentTransformRules::SnapToTargetNotIncludingScale);
	}
	RebuildVisuals();
}

void AZSWeapon::SetPreviewMode()
{
	bPreview = true;
	RebuildVisuals();
}

void AZSWeapon::SetShown(bool bInShown)
{
	bShown = bInShown;
	ApplyVisibility();
}

void AZSWeapon::SetFirstPersonHidden(bool bHidden)
{
	if (bFirstPersonHidden != bHidden)
	{
		bFirstPersonHidden = bHidden;
		ApplyVisibility();
	}
}

void AZSWeapon::ApplyVisibility()
{
	FirstPersonRoot->SetHiddenInGame(!bShown || bFirstPersonHidden || bPreview, true);
	ThirdPersonRoot->SetHiddenInGame(!bShown, true);
	if (FirstPersonFlash)
	{
		FirstPersonFlash->SetHiddenInGame(FlashTimeLeft <= 0.f || !bShown || bFirstPersonHidden);
	}
	if (ThirdPersonFlash)
	{
		ThirdPersonFlash->SetHiddenInGame(FlashTimeLeft <= 0.f || !bShown);
	}
}

FLinearColor AZSWeapon::RoleColor(EZSRole Role) const
{
	const FZSCamo& Camo = ZSWeaponDB::Camo(Build.Camo);
	switch (Role)
	{
	case EZSRole::Camo:    return Camo.Main;
	case EZSRole::Accent:  return Camo.Accent;
	case EZSRole::Metal:   return FLinearColor(0.05f, 0.05f, 0.06f);
	case EZSRole::Polymer: return FLinearColor(0.1f, 0.1f, 0.11f);
	case EZSRole::Glass:   return FLinearColor(0.2f, 0.8f, 1.f);
	case EZSRole::Red:     return FLinearColor(1.f, 0.02f, 0.02f);
	case EZSRole::Wood:    return FLinearColor(0.42f, 0.24f, 0.1f);
	}
	return Camo.Main;
}

void AZSWeapon::ClearVisuals()
{
	for (UStaticMeshComponent* Part : FirstPersonParts)
	{
		if (Part)
		{
			Part->DestroyComponent();
		}
	}
	for (UStaticMeshComponent* Part : ThirdPersonParts)
	{
		if (Part)
		{
			Part->DestroyComponent();
		}
	}
	FirstPersonParts.Reset();
	ThirdPersonParts.Reset();
	FirstPersonFlash = nullptr;
	ThirdPersonFlash = nullptr;
}

void AZSWeapon::RebuildVisuals()
{
	if (GetNetMode() == NM_DedicatedServer || Build.WeaponId.IsNone())
	{
		return;
	}
	ClearVisuals();
	if (bPreview)
	{
		BuildSet(ThirdPersonRoot, false, ThirdPersonParts);
	}
	else if (bAttached)
	{
		BuildSet(FirstPersonRoot, true, FirstPersonParts);
		BuildSet(ThirdPersonRoot, false, ThirdPersonParts);
	}
	ApplyVisibility();
}

void AZSWeapon::BuildSet(USceneComponent* Parent, bool bFirstPerson, TArray<TObjectPtr<UStaticMeshComponent>>& OutParts)
{
	UZSArt* Art = UZSArt::Get(this);
	if (!Art || !Parent)
	{
		return;
	}
	const FZSWeaponDef& Def = GetDef();
	const FZSWeaponModel& Model = Def.Model;

	auto Finish = [&](UStaticMeshComponent* Part)
	{
		if (!Part)
		{
			return;
		}
		if (!bPreview)
		{
			if (bFirstPerson)
			{
				Part->SetOnlyOwnerSee(true);
				Part->SetCastShadow(false);
			}
			else
			{
				Part->SetOwnerNoSee(true);
				Part->bCastHiddenShadow = true;
			}
		}
		OutParts.Add(Part);
	};
	auto AddPart = [&](const FZSPart& P, const FVector& Offset)
	{
		Finish(Art->MakePart(this, Parent, P.Shape, P.Center + Offset, P.Size, P.Rot, RoleColor(P.Role)));
	};

	// Which base parts get replaced by attachments.
	const bool bHasMag = !Build.GetAttachment(EZSSlot::Magazine).IsNone();
	const bool bHasStock = !Build.GetAttachment(EZSSlot::Stock).IsNone();
	const bool bHasOptic = !Build.GetAttachment(EZSSlot::Optic).IsNone();

	for (const FZSPart& P : Model.Parts)
	{
		if ((P.Tag == EZSPartTag::Mag && bHasMag) || (P.Tag == EZSPartTag::Stock && bHasStock) || (P.Tag == EZSPartTag::Iron && bHasOptic))
		{
			continue;
		}
		AddPart(P, FVector::ZeroVector);
	}

	float BarrelExtend = 0.f;
	if (const FZSAttachmentDef* Barrel = ZSWeaponDB::FindAttachment(Build.GetAttachment(EZSSlot::Barrel)))
	{
		BarrelExtend = Barrel->Extend;
	}
	for (int32 SlotIndex = 0; SlotIndex < ZS_NUM_SLOTS; ++SlotIndex)
	{
		const EZSSlot Slot = static_cast<EZSSlot>(SlotIndex);
		const FZSAttachmentDef* A = ZSWeaponDB::FindAttachment(Build.GetAttachment(Slot));
		if (!A || !ZSWeaponDB::IsCompatible(Def, *A))
		{
			continue;
		}
		FVector Socket = Model.Sockets[SlotIndex];
		if (Slot == EZSSlot::Muzzle)
		{
			Socket.X += BarrelExtend;
		}
		for (const FZSPart& P : A->Parts)
		{
			AddPart(P, Socket);
		}
	}

	// Muzzle flash (hidden until fired)
	UStaticMeshComponent* Flash = Art->MakePart(this, Parent, EZSShape::Sphere, Stats.MuzzlePos + FVector(4.f, 0.f, 0.f), FVector(9.f, 6.f, 6.f), FRotator::ZeroRotator, FLinearColor(1.f, 0.75f, 0.2f));
	Flash->SetCastShadow(false);
	Flash->SetHiddenInGame(true);
	if (!bPreview)
	{
		if (bFirstPerson)
		{
			Flash->SetOnlyOwnerSee(true);
			FirstPersonFlash = Flash;
		}
		else
		{
			Flash->SetOwnerNoSee(true);
			ThirdPersonFlash = Flash;
		}
	}
	OutParts.Add(Flash);

	if (bPreview)
	{
		return;
	}

	// Arms -------------------------------------------------------------
	if (bFirstPerson)
	{
		const FVector HandR = Model.RightHand;
		const FVector HandL = Model.LeftHand;
		const FVector ElbowR = HandR + FVector(-20.f, 9.f, -12.f);
		const FVector ElbowL = HandL + FVector(-18.f, -12.f, -14.f);
		Finish(Art->MakeLimb(this, Parent, HandR, ElbowR, 8.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, ElbowR, ElbowR + FVector(-28.f, 8.f, -18.f), 10.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, HandL, ElbowL, 8.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, ElbowL, ElbowL + FVector(-28.f, -8.f, -18.f), 10.f, SleeveColor));
		Finish(Art->MakePart(this, Parent, EZSShape::Sphere, HandR, FVector(7.f, 6.f, 7.f), FRotator::ZeroRotator, GloveColor));
		Finish(Art->MakePart(this, Parent, EZSShape::Sphere, HandL, FVector(7.f, 6.f, 7.f), FRotator::ZeroRotator, GloveColor));
	}
	else
	{
		// Shoulders expressed in the weapon's frame (weapon anchor sits at TPAnchorOffset from the pivot).
		const FVector ShoulderR = ZSBody::ShoulderR - ZSBody::TPAnchorOffset;
		const FVector ShoulderL = ZSBody::ShoulderL - ZSBody::TPAnchorOffset;
		const FVector HandR = Model.RightHand;
		const FVector HandL = Model.LeftHand;
		const FVector ElbowR = (HandR + ShoulderR) * 0.5f + FVector(-6.f, 8.f, -12.f);
		const FVector ElbowL = (HandL + ShoulderL) * 0.5f + FVector(-4.f, -8.f, -12.f);
		Finish(Art->MakeLimb(this, Parent, ShoulderR, ElbowR, 12.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, ElbowR, HandR, 10.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, ShoulderL, ElbowL, 12.f, SleeveColor));
		Finish(Art->MakeLimb(this, Parent, ElbowL, HandL, 10.f, SleeveColor));
		Finish(Art->MakePart(this, Parent, EZSShape::Sphere, HandR, FVector(9.f), FRotator::ZeroRotator, GloveColor));
		Finish(Art->MakePart(this, Parent, EZSShape::Sphere, HandL, FVector(9.f), FRotator::ZeroRotator, GloveColor));
	}
}

FVector AZSWeapon::GetMuzzleLocation(bool bFirstPerson) const
{
	const USceneComponent* Frame = bFirstPerson ? FirstPersonRoot.Get() : ThirdPersonRoot.Get();
	return Frame->GetComponentTransform().TransformPosition(Stats.MuzzlePos);
}

void AZSWeapon::PlayMuzzleFlash(bool bFirstPerson)
{
	if (Stats.bSuppressed)
	{
		return;
	}
	FlashTimeLeft = 0.045f;
	UStaticMeshComponent* Flash = bFirstPerson ? FirstPersonFlash.Get() : ThirdPersonFlash.Get();
	if (Flash)
	{
		Flash->SetHiddenInGame(false);
		Flash->SetRelativeRotation(FRotator(0.f, 0.f, FMath::FRandRange(0.f, 360.f)));
		const float Scale = FMath::FRandRange(0.8f, 1.3f);
		Flash->SetRelativeScale3D(FVector(0.09f * Scale * 1.4f, 0.06f * Scale, 0.06f * Scale));
	}
	FlashLight->SetWorldLocation(GetMuzzleLocation(bFirstPerson));
	FlashLight->SetVisibility(true);
	FlashLight->SetIntensity(6000.f);
}

void AZSWeapon::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	if (FlashTimeLeft > 0.f)
	{
		FlashTimeLeft -= DeltaSeconds;
		if (FlashTimeLeft <= 0.f)
		{
			FlashLight->SetVisibility(false);
			if (FirstPersonFlash)
			{
				FirstPersonFlash->SetHiddenInGame(true);
			}
			if (ThirdPersonFlash)
			{
				ThirdPersonFlash->SetHiddenInGame(true);
			}
		}
	}
	if (bPreview)
	{
		ThirdPersonRoot->AddRelativeRotation(FRotator(0.f, 25.f * DeltaSeconds, 0.f));
	}
}
