#include "AI/ZSBotController.h"
#include "Player/ZSCharacter.h"
#include "Player/ZSPlayerState.h"
#include "Game/ZSGameState.h"
#include "Weapons/ZSWeapon.h"
#include "Weapons/ZSWeaponData.h"
#include "World/ZSMapGenerator.h"
#include "GameFramework/CharacterMovementComponent.h"
#include "Engine/World.h"
#include "EngineUtils.h"

int32 AZSBotController::NextBotIndex = 0;

AZSBotController::AZSBotController()
{
	bWantsPlayerState = true;
	bSetControlRotationFromPawnOrientation = false;
	PrimaryActorTick.bCanEverTick = true;
}

void AZSBotController::InitBot(int32 InDifficulty, const FZSLoadout& InLoadout)
{
	Difficulty = FMath::Clamp(InDifficulty, 0, 2);
	Loadout = InLoadout;
	BotIndex = NextBotIndex++;
	Rng.Initialize(BotIndex * 7919 + 17);
	switch (Difficulty)
	{
	case 0:
		ReactionTime = 0.65f; AimSpeed = 140.f; AimErrorDeg = 4.5f; VisionRange = 6000.f; VisionCos = 0.5f; HeadChance = 0.05f;
		break;
	case 2:
		ReactionTime = 0.22f; AimSpeed = 420.f; AimErrorDeg = 1.1f; VisionRange = 12000.f; VisionCos = 0.17f; HeadChance = 0.3f;
		break;
	default:
		ReactionTime = 0.4f; AimSpeed = 260.f; AimErrorDeg = 2.4f; VisionRange = 9000.f; VisionCos = 0.34f; HeadChance = 0.15f;
		break;
	}
}

AZSCharacter* AZSBotController::GetBody() const
{
	return Cast<AZSCharacter>(GetPawn());
}

void AZSBotController::OnPossess(APawn* InPawn)
{
	Super::OnPossess(InPawn);
	Target.Reset();
	bTargetVisible = false;
	bHasWander = false;
	bTriggerDown = bSprinting = bInteracting = bAiming = false;
	NextGoalUpdate = 0.f;
	StuckTimer = 0.f;
	LastPosition = InPawn ? InPawn->GetActorLocation() : FVector::ZeroVector;
	SetControlRotation(InPawn ? InPawn->GetActorRotation() : FRotator::ZeroRotator);
}

void AZSBotController::OnUnPossess()
{
	Super::OnUnPossess();
	Target.Reset();
}

void AZSBotController::SetSprint(bool bOn)
{
	AZSCharacter* Body = GetBody();
	if (Body && bOn != Body->IsSprinting())
	{
		Body->RequestSprint(bOn);
	}
	bSprinting = bOn;
}

void AZSBotController::SetInteract(bool bOn)
{
	if (bOn != bInteracting)
	{
		bInteracting = bOn;
		if (AZSCharacter* Body = GetBody())
		{
			Body->SetInteractHeld(bOn);
		}
	}
}

void AZSBotController::SetAim(bool bOn)
{
	if (bOn != bAiming)
	{
		bAiming = bOn;
		if (AZSCharacter* Body = GetBody())
		{
			Body->SetAimHeld(bOn);
		}
	}
}

void AZSBotController::SetTrigger(bool bOn)
{
	if (bOn != bTriggerDown)
	{
		bTriggerDown = bOn;
		if (AZSCharacter* Body = GetBody())
		{
			Body->SetTriggerHeld(bOn);
		}
	}
}

bool AZSBotController::IsVisible(const AZSCharacter* Other) const
{
	const AZSCharacter* Body = GetBody();
	if (!Body || !Other)
	{
		return false;
	}
	FCollisionQueryParams Query(SCENE_QUERY_STAT(ZSBotSight), false);
	Query.AddIgnoredActor(Body);
	Query.AddIgnoredActor(Other);
	const FVector Eye = Body->GetPawnViewLocation();
	const FVector Chest = Other->GetActorLocation() + FVector(0.f, 0.f, 30.f);
	const FVector Head = Other->GetPawnViewLocation();
	return !GetWorld()->LineTraceTestByChannel(Eye, Chest, ECC_Visibility, Query) ||
		!GetWorld()->LineTraceTestByChannel(Eye, Head, ECC_Visibility, Query);
}

void AZSBotController::UpdatePerception(float Now)
{
	AZSCharacter* Body = GetBody();
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	if (!Body || !GS)
	{
		return;
	}
	const FVector Eye = Body->GetPawnViewLocation();
	const FVector Forward = GetControlRotation().Vector();
	AZSCharacter* Best = nullptr;
	float BestScore = TNumericLimits<float>::Max();
	for (TActorIterator<AZSCharacter> It(GetWorld()); It; ++It)
	{
		AZSCharacter* Other = *It;
		if (Other == Body || !Other->IsAlive() || !GS->AreEnemies(PlayerState, Other->GetPlayerState()))
		{
			continue;
		}
		const FVector ToOther = Other->GetActorLocation() - Eye;
		const float Dist = ToOther.Size();
		if (Dist > VisionRange)
		{
			continue;
		}
		const bool bInView = FVector::DotProduct(ToOther / FMath::Max(Dist, 1.f), Forward) > VisionCos;
		const bool bHeard = Dist < 1500.f || (Now - Other->GetLastLoudShotTime() < 1.5f && Dist < 7000.f);
		const bool bCurrent = Other == Target.Get();
		if (!bInView && !bHeard && !bCurrent)
		{
			continue;
		}
		if (!IsVisible(Other))
		{
			if (bHeard && !bCurrent && Dist < 7000.f && Now - LastSeenTime > 3.f)
			{
				// Heard but not seen: go investigate.
				LastSeenLocation = Other->GetActorLocation();
				LastSeenTime = Now - 1.f;
			}
			continue;
		}
		// Prefer whoever is closest, with a bonus for the current target (no flicking around).
		const float Score = Dist - (bCurrent ? 800.f : 0.f) - (bInView ? 0.f : -1500.f);
		if (Score < BestScore)
		{
			BestScore = Score;
			Best = Other;
		}
	}
	if (Best)
	{
		if (Best != Target.Get())
		{
			Target = Best;
			// Surprised from behind? Turning takes extra time.
			const bool bBehind = FVector::DotProduct((Best->GetActorLocation() - Eye).GetSafeNormal(), Forward) < 0.f;
			TargetReactTime = Now + ReactionTime * Rng.FRandRange(0.8f, 1.3f) + (bBehind ? 0.25f : 0.f);
			bAimHead = Rng.FRand() < HeadChance;
		}
		bTargetVisible = true;
		LastSeenLocation = Best->GetActorLocation();
		LastSeenTime = Now;
	}
	else
	{
		bTargetVisible = false;
		if (Target.IsValid() && (!Target->IsAlive() || Now - LastSeenTime > 2.f))
		{
			Target.Reset();
		}
	}
}

FVector AZSBotController::ChooseWanderPoint()
{
	AZSMapGenerator* Map = AZSMapGenerator::Find(this);
	if (!Map)
	{
		return GetPawn() ? GetPawn()->GetActorLocation() : FVector::ZeroVector;
	}
	// Mostly roam between points of interest (that is where the fights are), sometimes anywhere.
	const TArray<FZSPoi>& Pois = Map->GetPois();
	if (Pois.Num() > 0 && Rng.FRand() < 0.7f)
	{
		const FZSPoi& Poi = Pois[Rng.RandRange(0, Pois.Num() - 1)];
		const FVector2D P = Poi.Center + FVector2D(Rng.FRandRange(-1.f, 1.f), Rng.FRandRange(-1.f, 1.f)) * Poi.Radius * 0.6f;
		if (!Map->IsBlocked2D(P, 150.f))
		{
			return Map->GetGroundPoint(P);
		}
	}
	return Map->RandomOpenPoint(Rng, 3000.f);
}

void AZSBotController::UpdateGoal(float Now)
{
	const AZSGameMode* GM = GetWorld()->GetAuthGameMode<AZSGameMode>();
	Goal = GM ? GM->GetBotGoal(this) : FZSBotGoal();
	if (Goal.bValid)
	{
		return;
	}
	// No objective: chase what we last saw, otherwise wander.
	if (Now - LastSeenTime < 6.f)
	{
		Goal.bValid = true;
		Goal.Location = LastSeenLocation;
		Goal.AcceptRadius = 400.f;
		return;
	}
	const APawn* Body = GetPawn();
	if (!bHasWander || (Body && FVector::Dist2D(Body->GetActorLocation(), WanderPoint) < 500.f))
	{
		WanderPoint = ChooseWanderPoint();
		bHasWander = true;
	}
	Goal.bValid = true;
	Goal.Location = WanderPoint;
	Goal.AcceptRadius = 500.f;
}

FVector AZSBotController::SteerDirection(const FVector& Desired) const
{
	const AZSCharacter* Body = GetBody();
	if (!Body || Desired.IsNearlyZero())
	{
		return Desired;
	}
	FCollisionQueryParams Query(SCENE_QUERY_STAT(ZSBotSteer), false);
	Query.AddIgnoredActor(Body);
	const FVector Feet = Body->GetActorLocation();
	auto Clear = [&](const FVector& Dir)
	{
		// Only walls count: slopes we can walk up are fine.
		for (const float Z : { -40.f, 40.f })
		{
			const FVector Start = Feet + FVector(0.f, 0.f, Z);
			FHitResult Hit;
			if (GetWorld()->SweepSingleByChannel(Hit, Start, Start + Dir * 260.f, FQuat::Identity, ECC_Pawn, FCollisionShape::MakeSphere(30.f), Query) &&
				Hit.ImpactNormal.Z < 0.6f)
			{
				return false;
			}
		}
		return true;
	};
	if (Clear(Desired))
	{
		return Desired;
	}
	static const float Angles[] = { 30.f, -30.f, 60.f, -60.f, 90.f, -90.f, 125.f, -125.f };
	for (float Angle : Angles)
	{
		const FVector Dir = Desired.RotateAngleAxis(Angle * (BotIndex % 2 ? 1.f : -1.f), FVector::UpVector);
		if (Clear(Dir))
		{
			return Dir;
		}
	}
	return Desired;
}

void AZSBotController::UpdateMovement(float DeltaSeconds, float Now)
{
	AZSCharacter* Body = GetBody();
	const AZSGameState* GS = GetWorld()->GetGameState<AZSGameState>();
	if (!Body || (GS && GS->IsGameplayFrozen()))
	{
		SetSprint(false);
		return;
	}
	const FVector Location = Body->GetActorLocation();
	const bool bEngaging = Target.IsValid() && bTargetVisible;
	FVector ToGoal = Goal.bValid ? (Goal.Location - Location) : FVector::ZeroVector;
	ToGoal.Z = 0.f;
	const float GoalDist = ToGoal.Size();
	const bool bAtGoal = !Goal.bValid || GoalDist < Goal.AcceptRadius;

	// Plant / defuse: stand still and hold the button.
	SetInteract(Goal.bInteract && bAtGoal && !bEngaging);
	if (bInteracting)
	{
		SetSprint(false);
		return;
	}

	FVector Move = FVector::ZeroVector;
	if (bEngaging)
	{
		// Strafe while shooting, close distance if out of range, back off if too close.
		if (Now >= NextStrafeFlip)
		{
			StrafeSign = Rng.FRand() < 0.5f ? -1.f : 1.f;
			NextStrafeFlip = Now + Rng.FRandRange(0.5f, 1.4f);
		}
		FVector ToTarget = Target->GetActorLocation() - Location;
		ToTarget.Z = 0.f;
		const float Dist = ToTarget.Size();
		const FVector Fwd = ToTarget.GetSafeNormal();
		const FVector Right = FVector::CrossProduct(FVector::UpVector, Fwd);
		const AZSWeapon* Weapon = Body->GetCurrentWeapon();
		const float Ideal = Weapon ? FMath::Clamp(Weapon->GetStats().RangeStart * 0.8f, 600.f, 4000.f) : 2000.f;
		float Approach = 0.f;
		if (Dist > Ideal * 1.4f) Approach = 0.7f;
		else if (Dist < Ideal * 0.35f) Approach = -0.5f;
		Move = Right * StrafeSign * (Difficulty == 0 ? 0.4f : 0.8f) + Fwd * Approach;
		SetSprint(false);
	}
	else if (!bAtGoal)
	{
		Move = ToGoal / FMath::Max(GoalDist, 1.f);
		SetSprint(GoalDist > 1800.f && !Target.IsValid());
	}
	else
	{
		SetSprint(false);
	}

	if (!Move.IsNearlyZero())
	{
		if (Now < DetourUntil)
		{
			Move = DetourDir;
		}
		else
		{
			Move = SteerDirection(Move.GetSafeNormal());
		}
		Body->AddMovementInput(Move.GetSafeNormal(), FMath::Min(1.f, Move.Size()));

		// Stuck detection: trying to move but not getting anywhere -> hop and detour.
		const float Moved = FVector::Dist2D(Location, LastPosition);
		if (Moved < 60.f * DeltaSeconds && Body->GetCharacterMovement()->IsMovingOnGround())
		{
			StuckTimer += DeltaSeconds;
			if (StuckTimer > 0.6f)
			{
				Body->RequestJump();
				DetourDir = Move.GetSafeNormal().RotateAngleAxis(Rng.FRandRange(60.f, 120.f) * (Rng.FRand() < 0.5f ? -1.f : 1.f), FVector::UpVector);
				DetourUntil = Now + Rng.FRandRange(0.6f, 1.2f);
				StuckTimer = 0.f;
				bHasWander = Rng.FRand() < 0.5f ? false : bHasWander;
			}
		}
		else
		{
			StuckTimer = 0.f;
		}
	}
	LastPosition = Location;
}

void AZSBotController::UpdateAim(float DeltaSeconds, float Now)
{
	AZSCharacter* Body = GetBody();
	if (!Body)
	{
		return;
	}
	const FVector Eye = Body->GetPawnViewLocation();
	FRotator Desired = GetControlRotation();
	float Speed = AimSpeed;

	if (Target.IsValid() && (bTargetVisible || Now - LastSeenTime < 1.f))
	{
		const FVector AimPoint = bTargetVisible
			? (bAimHead ? Target->GetPawnViewLocation() : Target->GetActorLocation() + FVector(0.f, 0.f, 25.f))
			: LastSeenLocation + FVector(0.f, 0.f, 40.f);
		if (Now >= NextNoise)
		{
			NextNoise = Now + Rng.FRandRange(0.25f, 0.6f);
			const float Err = AimErrorDeg * (Body->IsAiming() ? 0.6f : 1.f) * (Body->GetVelocity().Size2D() > 200.f ? 1.4f : 1.f);
			AimNoiseTarget = FRotator(Rng.FRandRange(-Err, Err) * 0.6f, Rng.FRandRange(-Err, Err), 0.f);
		}
		AimNoise = FMath::RInterpTo(AimNoise, AimNoiseTarget, DeltaSeconds, 3.f);
		Desired = (AimPoint - Eye).Rotation() + AimNoise;
		if (Now < TargetReactTime)
		{
			Speed *= 0.35f; // still reacting
		}
	}
	else if (Goal.bValid && Goal.bHold && FVector::Dist2D(Body->GetActorLocation(), Goal.Location) < Goal.AcceptRadius * 1.5f)
	{
		// Guarding: scan the area slowly.
		if (Now >= NextHoldLook)
		{
			NextHoldLook = Now + Rng.FRandRange(1.5f, 3.5f);
			HoldLookYaw = Rng.FRandRange(0.f, 360.f);
		}
		Desired = FRotator(0.f, HoldLookYaw, 0.f);
		Speed *= 0.4f;
	}
	else
	{
		const FVector Vel = Body->GetVelocity();
		if (Vel.Size2D() > 100.f)
		{
			Desired = FRotator(-3.f, Vel.Rotation().Yaw, 0.f);
		}
		Speed *= 0.6f;
	}

	const FRotator Current = GetControlRotation();
	FRotator Delta = (Desired - Current).GetNormalized();
	const float MaxStep = Speed * DeltaSeconds;
	// Ease in when close to the target angle, cap speed when far.
	Delta.Yaw = FMath::Clamp(Delta.Yaw * FMath::Min(1.f, DeltaSeconds * 12.f), -MaxStep, MaxStep);
	Delta.Pitch = FMath::Clamp(Delta.Pitch * FMath::Min(1.f, DeltaSeconds * 12.f), -MaxStep, MaxStep);
	Delta.Roll = 0.f;
	FRotator NewRot = Current + Delta;
	NewRot.Pitch = FMath::ClampAngle(NewRot.Pitch, -80.f, 80.f);
	SetControlRotation(NewRot);
}

void AZSBotController::UpdateCombat(float Now)
{
	AZSCharacter* Body = GetBody();
	if (!Body)
	{
		return;
	}
	AZSWeapon* Weapon = Body->GetCurrentWeapon();
	const bool bEngaging = Target.IsValid() && bTargetVisible && Now >= TargetReactTime;
	if (!Weapon)
	{
		SetTrigger(false);
		return;
	}
	const FZSWeaponStats& Stats = Weapon->GetStats();

	if (!bEngaging)
	{
		SetTrigger(false);
		SetAim(false);
		// Top up between fights.
		if (!Body->IsReloading() && Weapon->CanReload() && Weapon->AmmoInMag < Stats.MagSize * 0.5f && !Target.IsValid())
		{
			Body->RequestReload();
		}
		return;
	}

	const FVector Eye = Body->GetPawnViewLocation();
	const FVector ToTarget = Target->GetActorLocation() - Eye;
	const float Dist = ToTarget.Size();

	// Out of ammo up close: switch to the sidearm (faster than reloading, very CoD).
	if (Weapon->AmmoInMag == 0)
	{
		SetTrigger(false);
		if (Dist < 1500.f && Now >= NextSwitch && Body->GetWeapon(1 - Body->GetCurrentWeaponIndex()) && Body->GetWeapon(1 - Body->GetCurrentWeaponIndex())->AmmoInMag > 0)
		{
			NextSwitch = Now + 3.f;
			Body->RequestSwitchWeapon(-1);
		}
		else if (!Body->IsReloading())
		{
			Body->RequestReload();
		}
		return;
	}

	if (Dist < 170.f)
	{
		Body->RequestMelee();
	}
	if (Difficulty > 0 && Now >= NextGrenade && Body->GetGrenades() > 0 && Dist > 1200.f && Dist < 2400.f && Rng.FRand() < 0.01f * Difficulty)
	{
		NextGrenade = Now + 15.f;
		Body->RequestGrenade();
	}

	// Launchers are for range: too close and we'd blow ourselves up.
	if (Stats.bProjectile && Dist < 700.f)
	{
		SetTrigger(false);
		if (Now >= NextSwitch && Body->GetWeapon(1 - Body->GetCurrentWeaponIndex()))
		{
			NextSwitch = Now + 3.f;
			Body->RequestSwitchWeapon(-1);
		}
		return;
	}

	// ADS at range (shotguns and close fights stay hip-fire).
	SetAim(Dist > 900.f && Weapon->GetDef().Class != EZSWeaponClass::Shotgun);

	const float AimError = FMath::RadiansToDegrees(FMath::Acos(FMath::Clamp(FVector::DotProduct(GetControlRotation().Vector(), ToTarget / FMath::Max(Dist, 1.f)), -1.f, 1.f)));
	const float Tolerance = FMath::RadiansToDegrees(FMath::Atan2(70.f, Dist)) + (Difficulty == 0 ? 3.f : 1.5f);
	const bool bOnTarget = AimError < Tolerance && Dist < Stats.MaxRange;
	if (Stats.FireMode == EZSFireMode::Auto)
	{
		SetTrigger(bOnTarget);
	}
	else
	{
		// Tap-fire semi and burst weapons.
		SetTrigger(bOnTarget && !bTriggerDown);
	}
}

void AZSBotController::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	AZSCharacter* Body = GetBody();
	if (!Body || !Body->IsAlive())
	{
		return;
	}
	const float Now = GetWorld()->GetTimeSeconds();
	if (Now >= NextPerception)
	{
		NextPerception = Now + 0.15f;
		UpdatePerception(Now);
	}
	if (Now >= NextGoalUpdate)
	{
		NextGoalUpdate = Now + 0.6f;
		UpdateGoal(Now);
	}
	UpdateMovement(DeltaSeconds, Now);
	UpdateAim(DeltaSeconds, Now);
	UpdateCombat(Now);
}
