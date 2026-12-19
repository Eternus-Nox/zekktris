#include "Weapons/ZSWeaponData.h"

namespace
{
	constexpr uint32 Bit(EZSWeaponClass Class) { return 1u << static_cast<uint32>(Class); }

	constexpr uint32 MaskAR = 1u << 0;
	constexpr uint32 MaskSMG = 1u << 1;
	constexpr uint32 MaskLMG = 1u << 2;
	constexpr uint32 MaskDMR = 1u << 3;
	constexpr uint32 MaskSniper = 1u << 4;
	constexpr uint32 MaskShotgun = 1u << 5;
	constexpr uint32 MaskPistol = 1u << 6;
	constexpr uint32 MaskLauncher = 1u << 7;
	constexpr uint32 MaskPrimary = MaskAR | MaskSMG | MaskLMG | MaskDMR | MaskSniper | MaskShotgun;
	constexpr uint32 MaskAll = MaskPrimary | MaskPistol;

	// ---------------------------------------------------------------- part helpers

	FZSPart Box(const FVector& C, const FVector& S, EZSRole Role, const FRotator& Rot = FRotator::ZeroRotator, EZSPartTag Tag = EZSPartTag::None)
	{
		FZSPart P;
		P.Shape = EZSShape::Cube;
		P.Center = C;
		P.Size = S;
		P.Rot = Rot;
		P.Role = Role;
		P.Tag = Tag;
		return P;
	}

	/** Cylinder lying along +X. */
	FZSPart CylX(const FVector& C, float Length, float Dia, EZSRole Role, EZSPartTag Tag = EZSPartTag::None)
	{
		FZSPart P;
		P.Shape = EZSShape::Cylinder;
		P.Center = C;
		P.Size = FVector(Dia, Dia, Length);
		P.Rot = FRotator(-90.f, 0.f, 0.f);
		P.Role = Role;
		P.Tag = Tag;
		return P;
	}

	/** Upright cylinder. */
	FZSPart CylZ(const FVector& C, float Height, float Dia, EZSRole Role, const FRotator& Rot = FRotator::ZeroRotator)
	{
		FZSPart P;
		P.Shape = EZSShape::Cylinder;
		P.Center = C;
		P.Size = FVector(Dia, Dia, Height);
		P.Rot = Rot;
		P.Role = Role;
		return P;
	}

	/** Cylinder lying along Y (drums, revolver cylinders seen from the side). */
	FZSPart CylY(const FVector& C, float Length, float Dia, EZSRole Role, EZSPartTag Tag = EZSPartTag::None)
	{
		FZSPart P;
		P.Shape = EZSShape::Cylinder;
		P.Center = C;
		P.Size = FVector(Dia, Dia, Length);
		P.Rot = FRotator(0.f, 0.f, 90.f);
		P.Role = Role;
		P.Tag = Tag;
		return P;
	}

	FZSPart Ball(const FVector& C, const FVector& S, EZSRole Role)
	{
		FZSPart P;
		P.Shape = EZSShape::Sphere;
		P.Center = C;
		P.Size = S;
		P.Role = Role;
		return P;
	}

	/** An open octagonal tube along X, so you can look through a scope when aiming. */
	void AddTube(TArray<FZSPart>& Parts, const FVector& Center, float Length, float Radius, float Wall, EZSRole Role)
	{
		const int32 Sides = 8;
		const float Width = 2.f * Radius * FMath::Tan(PI / Sides) + 0.2f;
		for (int32 Index = 0; Index < Sides; ++Index)
		{
			const float Angle = 360.f * Index / Sides;
			const float Rad = FMath::DegreesToRadians(Angle);
			const FVector Offset(0.f, FMath::Cos(Rad) * Radius, FMath::Sin(Rad) * Radius);
			// Each panel faces outward: roll the panel so its thin axis points radially.
			Parts.Add(Box(Center + Offset, FVector(Length, Width, Wall), Role, FRotator(0.f, 0.f, Angle + 90.f)));
		}
	}

	// ---------------------------------------------------------------- model builder

	struct FModelParams
	{
		float RecLen = 26.f, RecH = 8.f, RecW = 4.5f;
		float GuardLen = 18.f, GuardH = 6.f, GuardW = 5.f;
		float BarrelLen = 14.f, BarrelDia = 2.2f;
		int32 StockStyle = 1; // 0 none, 1 solid, 2 skeleton, 3 wood
		float StockLen = 22.f, StockH = 8.f;
		int32 MagStyle = 0; // 0 curved box, 1 shotgun tube, 2 LMG box, 3 straight box
		float MagLen = 16.f, MagDepth = 7.f, MagAngle = 12.f;
		float GripLen = 10.f;
		bool bPump = false;
		bool bBolt = false;
		bool bBipod = false;
		bool bPistol = false;
		bool bRevolver = false;
		FVector Hip = FVector(34.f, 13.f, -15.f);
	};

	FZSWeaponModel BuildPistol(const FModelParams& P)
	{
		FZSWeaponModel M;
		TArray<FZSPart>& Parts = M.Parts;
		const float SlideLen = P.RecLen;
		const float SlideFront = SlideLen - 6.f;

		if (P.bRevolver)
		{
			Parts.Add(Box(FVector(2.f, 0.f, 2.5f), FVector(12.f, 3.2f, 6.f), EZSRole::Camo));          // frame
			Parts.Add(CylX(FVector(3.5f, 0.f, 4.f), 6.f, 6.5f, EZSRole::Metal));                       // cylinder
			Parts.Add(CylX(FVector(8.f + P.BarrelLen * 0.5f, 0.f, 5.f), P.BarrelLen, 2.2f, EZSRole::Metal));
			Parts.Add(Box(FVector(8.f + P.BarrelLen * 0.5f, 0.f, 6.3f), FVector(P.BarrelLen, 1.2f, 1.2f), EZSRole::Camo));
			Parts.Add(Box(FVector(-3.f, 0.f, 6.6f), FVector(2.f, 1.f, 1.f), EZSRole::Metal));          // hammer
			M.Sockets[(int32)EZSSlot::Muzzle] = FVector(8.f + P.BarrelLen, 0.f, 5.f);
		}
		else
		{
			Parts.Add(Box(FVector(SlideLen * 0.5f - 6.f, 0.f, 4.5f), FVector(SlideLen, 3.2f, 3.6f), EZSRole::Camo)); // slide
			Parts.Add(Box(FVector(SlideLen * 0.5f - 7.f, 0.f, 1.6f), FVector(SlideLen - 2.f, 3.f, 2.4f), EZSRole::Polymer));
			Parts.Add(Box(FVector(SlideLen * 0.4f - 6.f, 1.7f, 5.f), FVector(5.f, 0.4f, 1.6f), EZSRole::Metal)); // port
			Parts.Add(CylX(FVector(SlideFront + 0.6f, 0.f, 4.5f), 1.2f, 1.4f, EZSRole::Metal));
			M.Sockets[(int32)EZSSlot::Muzzle] = FVector(SlideFront + 1.2f, 0.f, 4.5f);
		}

		// Grip, trigger, sights
		Parts.Add(Box(FVector(-3.5f, 0.f, -4.5f), FVector(4.5f, 3.1f, 10.f), EZSRole::Polymer, FRotator(-12.f, 0.f, 0.f)));
		Parts.Add(Box(FVector(1.5f, 0.f, -0.8f), FVector(5.f, 0.8f, 0.8f), EZSRole::Metal));
		Parts.Add(Box(FVector(0.5f, 0.f, 0.2f), FVector(0.6f, 0.6f, 1.6f), EZSRole::Metal));
		Parts.Add(Box(FVector(-4.5f, 0.f, -9.8f), FVector(4.6f, 3.3f, 1.f), EZSRole::Metal, FRotator(-12.f, 0.f, 0.f), EZSPartTag::Mag));
		Parts.Add(Box(FVector(-4.f, 0.7f, 6.9f), FVector(1.f, 0.8f, 1.4f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(-4.f, -0.7f, 6.9f), FVector(1.f, 0.8f, 1.4f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(SlideFront - 1.f, 0.f, 6.75f), FVector(1.f, 0.7f, 1.1f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		M.IronSightZ = 7.3f;

		M.Sockets[(int32)EZSSlot::Barrel] = M.Sockets[(int32)EZSSlot::Muzzle];
		M.Sockets[(int32)EZSSlot::Optic] = FVector(2.f, 0.f, 6.3f);
		M.Sockets[(int32)EZSSlot::Underbarrel] = FVector(SlideFront - 5.f, 0.f, 0.4f);
		M.Sockets[(int32)EZSSlot::Magazine] = FVector(-4.f, 0.f, -9.f);
		M.Sockets[(int32)EZSSlot::Stock] = FVector(-6.f, 0.f, 3.f);
		M.RightHand = FVector(-3.5f, 0.f, -4.f);
		M.LeftHand = FVector(-2.5f, -2.8f, -6.f);
		M.HipOffset = P.Hip;
		return M;
	}

	FZSWeaponModel BuildModel(const FModelParams& P)
	{
		if (P.bPistol)
		{
			return BuildPistol(P);
		}

		FZSWeaponModel M;
		TArray<FZSPart>& Parts = M.Parts;

		const float RecBack = -8.f;
		const float RecFront = RecBack + P.RecLen;
		const float RecZ = 3.f;
		const float RecTop = RecZ + P.RecH * 0.5f;
		const float RecBottom = RecZ - P.RecH * 0.5f;
		const float RecMid = (RecBack + RecFront) * 0.5f;

		// Receiver
		Parts.Add(Box(FVector(RecMid, 0.f, RecZ), FVector(P.RecLen, P.RecW, P.RecH), EZSRole::Camo));
		Parts.Add(Box(FVector(RecMid, 0.f, RecBottom + 1.f), FVector(P.RecLen * 0.92f, P.RecW + 0.4f, 2.f), EZSRole::Accent));
		Parts.Add(Box(FVector(RecBack + P.RecLen * 0.55f, P.RecW * 0.5f, RecZ + 1.f), FVector(6.f, 0.6f, 2.f), EZSRole::Metal)); // ejection port
		Parts.Add(Box(FVector(RecBack + P.RecLen * 0.5f, 0.f, RecTop + 0.6f), FVector(P.RecLen * 0.85f, 2.6f, 1.2f), EZSRole::Metal)); // top rail

		// Handguard
		const float GuardBack = RecFront;
		const float GuardFront = RecFront + P.GuardLen;
		const float GuardZ = RecTop - P.GuardH * 0.5f;
		if (P.GuardLen > 0.f)
		{
			Parts.Add(Box(FVector((GuardBack + GuardFront) * 0.5f, 0.f, GuardZ), FVector(P.GuardLen, P.GuardW, P.GuardH), EZSRole::Accent));
			for (int32 Vent = 0; Vent < 3; ++Vent)
			{
				const float X = GuardBack + P.GuardLen * (0.25f + 0.25f * Vent);
				Parts.Add(Box(FVector(X, P.GuardW * 0.5f, GuardZ), FVector(2.5f, 0.5f, P.GuardH * 0.5f), EZSRole::Metal));
				Parts.Add(Box(FVector(X, -P.GuardW * 0.5f, GuardZ), FVector(2.5f, 0.5f, P.GuardH * 0.5f), EZSRole::Metal));
			}
		}

		// Barrel
		const float BarrelZ = GuardZ + P.GuardH * 0.1f;
		const float BarrelStart = GuardFront - 2.f;
		const float BarrelEnd = GuardFront + P.BarrelLen;
		Parts.Add(CylX(FVector((BarrelStart + BarrelEnd) * 0.5f, 0.f, BarrelZ), BarrelEnd - BarrelStart, P.BarrelDia, EZSRole::Metal));

		// Iron sights: the tip of the front post sits exactly on the sight line.
		const float SightLine = RecTop + 3.6f;
		M.IronSightZ = SightLine;
		Parts.Add(Box(FVector(GuardFront - 1.5f, 0.f, RecTop + 0.6f), FVector(2.f, 2.8f, 1.2f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(GuardFront - 1.5f, 0.f, (RecTop + SightLine) * 0.5f), FVector(0.8f, 0.5f, SightLine - RecTop), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(RecBack + 3.f, 0.9f, RecTop + 2.1f), FVector(1.5f, 0.9f, 3.8f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(RecBack + 3.f, -0.9f, RecTop + 2.1f), FVector(1.5f, 0.9f, 3.8f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(RecBack + 3.f, 0.f, RecTop + 0.6f), FVector(1.5f, 2.8f, 1.2f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));

		// Grip and trigger
		Parts.Add(Box(FVector(-4.f, 0.f, RecBottom - P.GripLen * 0.5f + 1.f), FVector(4.f, P.RecW * 0.85f, P.GripLen), EZSRole::Polymer, FRotator(-15.f, 0.f, 0.f)));
		Parts.Add(Box(FVector(1.5f, 0.f, RecBottom - 2.2f), FVector(6.f, 0.8f, 0.8f), EZSRole::Metal));
		Parts.Add(Box(FVector(0.5f, 0.f, RecBottom - 1.f), FVector(0.6f, 0.6f, 2.f), EZSRole::Metal));

		// Magazine
		const FVector MagSocket(RecBack + P.RecLen * 0.62f, 0.f, RecBottom);
		switch (P.MagStyle)
		{
		case 0:
			Parts.Add(Box(MagSocket + FVector(1.f, 0.f, -P.MagLen * 0.5f), FVector(P.MagDepth, P.RecW * 0.75f, P.MagLen), EZSRole::Polymer, FRotator(P.MagAngle, 0.f, 0.f), EZSPartTag::Mag));
			break;
		case 1:
			Parts.Add(CylX(FVector((GuardBack + BarrelEnd) * 0.5f - 2.f, 0.f, BarrelZ - P.BarrelDia - 0.6f), BarrelEnd - GuardBack - 4.f, P.BarrelDia * 1.05f, EZSRole::Metal, EZSPartTag::Mag));
			break;
		case 2:
			Parts.Add(Box(MagSocket + FVector(0.f, -1.5f, -5.f), FVector(11.f, 9.f, 10.f), EZSRole::Accent, FRotator::ZeroRotator, EZSPartTag::Mag));
			Parts.Add(Box(MagSocket + FVector(0.f, 3.f, -1.f), FVector(4.f, 3.f, 3.f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Mag));
			break;
		default:
			Parts.Add(Box(MagSocket + FVector(0.f, 0.f, -P.MagLen * 0.5f), FVector(P.MagDepth, P.RecW * 0.75f, P.MagLen), EZSRole::Polymer, FRotator::ZeroRotator, EZSPartTag::Mag));
			break;
		}

		// Stock
		switch (P.StockStyle)
		{
		case 1:
			Parts.Add(Box(FVector(RecBack - P.StockLen * 0.5f, 0.f, RecZ - 0.5f), FVector(P.StockLen, 3.8f, P.StockH), EZSRole::Camo, FRotator::ZeroRotator, EZSPartTag::Stock));
			Parts.Add(Box(FVector(RecBack - P.StockLen - 0.8f, 0.f, RecZ - 0.5f), FVector(1.6f, 4.2f, P.StockH + 1.f), EZSRole::Polymer, FRotator::ZeroRotator, EZSPartTag::Stock));
			break;
		case 2:
			Parts.Add(Box(FVector(RecBack - P.StockLen * 0.5f, 0.f, RecZ + 2.f), FVector(P.StockLen, 1.6f, 1.6f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Stock));
			Parts.Add(Box(FVector(RecBack - P.StockLen * 0.5f, 0.f, RecZ - 2.5f), FVector(P.StockLen * 1.02f, 1.6f, 1.6f), EZSRole::Metal, FRotator(-10.f, 0.f, 0.f), EZSPartTag::Stock));
			Parts.Add(Box(FVector(RecBack - P.StockLen, 0.f, RecZ - 0.5f), FVector(1.8f, 3.6f, P.StockH), EZSRole::Polymer, FRotator::ZeroRotator, EZSPartTag::Stock));
			break;
		case 3:
			Parts.Add(Box(FVector(RecBack - P.StockLen * 0.5f, 0.f, RecZ - 1.f), FVector(P.StockLen, 4.f, P.StockH), EZSRole::Wood, FRotator::ZeroRotator, EZSPartTag::Stock));
			Parts.Add(Box(FVector(RecBack - P.StockLen * 0.45f, 0.f, RecZ + P.StockH * 0.5f), FVector(P.StockLen * 0.5f, 3.2f, 2.f), EZSRole::Polymer, FRotator::ZeroRotator, EZSPartTag::Stock));
			Parts.Add(Box(FVector(RecBack - P.StockLen - 0.8f, 0.f, RecZ - 1.f), FVector(1.6f, 4.4f, P.StockH + 1.f), EZSRole::Polymer, FRotator::ZeroRotator, EZSPartTag::Stock));
			break;
		default:
			break;
		}

		if (P.bPump)
		{
			Parts.Add(CylX(FVector(GuardBack + P.GuardLen * 0.5f, 0.f, BarrelZ - P.BarrelDia - 0.8f), 12.f, 4.4f, EZSRole::Polymer));
		}
		if (P.bBolt)
		{
			Parts.Add(Box(FVector(RecBack + P.RecLen * 0.3f, P.RecW * 0.5f + 1.5f, RecZ + 1.f), FVector(1.f, 3.f, 1.f), EZSRole::Metal));
			Parts.Add(Ball(FVector(RecBack + P.RecLen * 0.3f, P.RecW * 0.5f + 3.2f, RecZ + 1.f), FVector(2.2f), EZSRole::Metal));
		}
		if (P.bBipod)
		{
			Parts.Add(Box(FVector(GuardFront - 4.f, 1.2f, GuardZ - P.GuardH * 0.5f - 0.8f), FVector(12.f, 0.8f, 0.8f), EZSRole::Metal));
			Parts.Add(Box(FVector(GuardFront - 4.f, -1.2f, GuardZ - P.GuardH * 0.5f - 0.8f), FVector(12.f, 0.8f, 0.8f), EZSRole::Metal));
		}

		M.Sockets[(int32)EZSSlot::Muzzle] = FVector(BarrelEnd, 0.f, BarrelZ);
		M.Sockets[(int32)EZSSlot::Barrel] = FVector(BarrelEnd, 0.f, BarrelZ);
		M.Sockets[(int32)EZSSlot::Optic] = FVector(RecBack + P.RecLen * 0.42f, 0.f, RecTop + 1.2f);
		M.Sockets[(int32)EZSSlot::Underbarrel] = FVector(GuardBack + P.GuardLen * 0.55f, 0.f, GuardZ - P.GuardH * 0.5f);
		M.Sockets[(int32)EZSSlot::Magazine] = MagSocket;
		M.Sockets[(int32)EZSSlot::Stock] = FVector(RecBack, 0.f, RecZ);
		M.RightHand = FVector(-4.5f, 0.f, RecBottom - 3.5f);
		M.LeftHand = FVector(GuardBack + P.GuardLen * 0.45f, 0.f, GuardZ - P.GuardH * 0.5f - 1.5f);
		M.HipOffset = P.Hip;
		return M;
	}

	/** Shoulder-fired tube launcher. */
	FZSWeaponModel BuildLauncherModel()
	{
		FZSWeaponModel M;
		TArray<FZSPart>& Parts = M.Parts;
		const float TubeZ = 6.f;
		const float TubeDia = 11.f;
		const float TubeTop = TubeZ + TubeDia * 0.5f;
		Parts.Add(CylX(FVector(5.f, 0.f, TubeZ), 80.f, TubeDia, EZSRole::Camo));                     // tube
		Parts.Add(CylX(FVector(44.f, 0.f, TubeZ), 4.f, TubeDia + 2.f, EZSRole::Accent));             // front ring
		Parts.Add(CylX(FVector(-36.f, 0.f, TubeZ), 6.f, TubeDia + 3.f, EZSRole::Metal));             // rear flare
		Parts.Add(CylX(FVector(-20.f, 0.f, TubeZ), 3.f, TubeDia + 1.f, EZSRole::Accent));            // rear band
		Parts.Add(Box(FVector(-2.f, 0.f, -4.f), FVector(4.f, 3.4f, 10.f), EZSRole::Polymer, FRotator(-12.f, 0.f, 0.f))); // grip
		Parts.Add(Box(FVector(14.f, 0.f, -3.f), FVector(4.f, 3.f, 8.f), EZSRole::Polymer));          // fore grip
		Parts.Add(Box(FVector(2.f, 0.f, 0.f), FVector(7.f, 0.8f, 0.8f), EZSRole::Metal));            // trigger guard
		Parts.Add(Box(FVector(4.f, 0.f, TubeZ - TubeDia * 0.5f - 0.6f), FVector(22.f, 4.f, 1.4f), EZSRole::Metal)); // mount
		// Sights on top of the tube.
		const float SightLine = TubeTop + 3.f;
		M.IronSightZ = SightLine;
		Parts.Add(Box(FVector(22.f, 0.f, (TubeTop + SightLine) * 0.5f), FVector(1.f, 0.6f, SightLine - TubeTop), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(-8.f, 0.9f, TubeTop + 1.8f), FVector(1.5f, 0.9f, 3.6f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));
		Parts.Add(Box(FVector(-8.f, -0.9f, TubeTop + 1.8f), FVector(1.5f, 0.9f, 3.6f), EZSRole::Metal, FRotator::ZeroRotator, EZSPartTag::Iron));

		M.Sockets[(int32)EZSSlot::Muzzle] = FVector(46.f, 0.f, TubeZ);
		M.Sockets[(int32)EZSSlot::Barrel] = FVector(46.f, 0.f, TubeZ);
		M.Sockets[(int32)EZSSlot::Optic] = FVector(2.f, 0.f, TubeTop);
		M.Sockets[(int32)EZSSlot::Underbarrel] = FVector(16.f, 0.f, TubeZ - TubeDia * 0.5f);
		M.Sockets[(int32)EZSSlot::Magazine] = FVector(-30.f, 0.f, TubeZ);
		M.Sockets[(int32)EZSSlot::Stock] = FVector(-36.f, 0.f, TubeZ);
		M.RightHand = FVector(-3.f, 0.f, -5.f);
		M.LeftHand = FVector(14.f, 0.f, -6.f);
		M.HipOffset = FVector(36.f, 15.f, -19.f);
		return M;
	}

	// ---------------------------------------------------------------- weapons

	FZSWeaponDef MakeWeapon(const TCHAR* Id, const TCHAR* Name, const TCHAR* Blurb, EZSWeaponClass Class, bool bSecondary)
	{
		FZSWeaponDef Def;
		Def.Id = FName(Id);
		Def.Name = Name;
		Def.Blurb = Blurb;
		Def.Class = Class;
		Def.bSecondary = bSecondary;
		return Def;
	}

	TArray<FZSWeaponDef> BuildWeapons()
	{
		TArray<FZSWeaponDef> Out;

		{ // Balanced assault rifle
			FZSWeaponDef W = MakeWeapon(TEXT("vx7"), TEXT("VX-7"), TEXT("Fully automatic all-rounder. Controllable, reliable, deadly at mid range."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 28; S.MinDamage = 20; S.RangeStart = 2500; S.RangeEnd = 5000; S.RPM = 720; S.MagSize = 30; S.ReserveMags = 4;
			S.ReloadTime = 2.1f; S.AdsTime = 0.26f; S.Zoom = 1.25f; S.HipSpread = 4.5f; S.AdsSpread = 0.1f; S.RecoilV = 0.55f; S.RecoilH = 0.22f;
			S.MoveSpeed = 0.95f; S.SprintToFire = 0.22f;
			FModelParams P; P.RecLen = 27; P.GuardLen = 19; P.BarrelLen = 12;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Heavy hitting assault rifle
			FZSWeaponDef W = MakeWeapon(TEXT("kestrel"), TEXT("Kestrel"), TEXT("Slower, harder hitting rifle with a kick to match."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 34; S.MinDamage = 24; S.RangeStart = 2800; S.RangeEnd = 5500; S.RPM = 600; S.MagSize = 25; S.ReserveMags = 4;
			S.ReloadTime = 2.3f; S.AdsTime = 0.29f; S.Zoom = 1.25f; S.HipSpread = 5.f; S.AdsSpread = 0.1f; S.RecoilV = 0.75f; S.RecoilH = 0.2f;
			S.MoveSpeed = 0.94f; S.SprintToFire = 0.25f;
			FModelParams P; P.RecLen = 29; P.RecH = 9; P.GuardLen = 16; P.GuardH = 7; P.BarrelLen = 16; P.BarrelDia = 2.6f; P.MagAngle = 4; P.StockStyle = 1; P.StockH = 9;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Burst rifle
			FZSWeaponDef W = MakeWeapon(TEXT("trident"), TEXT("Trident"), TEXT("Three-round burst. Two bursts drop anyone at range."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Burst; S.BurstCount = 3; S.BurstDelay = 0.22f;
			S.Damage = 34; S.MinDamage = 25; S.RangeStart = 3500; S.RangeEnd = 6500; S.RPM = 900; S.MagSize = 30; S.ReserveMags = 4;
			S.ReloadTime = 2.2f; S.AdsTime = 0.27f; S.Zoom = 1.3f; S.HipSpread = 4.5f; S.AdsSpread = 0.08f; S.RecoilV = 0.45f; S.RecoilH = 0.15f;
			S.MoveSpeed = 0.95f;
			FModelParams P; P.RecLen = 24; P.RecH = 8.5f; P.GuardLen = 22; P.BarrelLen = 10; P.StockStyle = 2; P.MagStyle = 3; P.MagLen = 14;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Fast SMG
			FZSWeaponDef W = MakeWeapon(TEXT("hornet"), TEXT("Hornet"), TEXT("Blistering fire rate. Built for rushing rooms."), EZSWeaponClass::SMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 24; S.MinDamage = 14; S.RangeStart = 900; S.RangeEnd = 2400; S.RPM = 880; S.MagSize = 32; S.ReserveMags = 4;
			S.ReloadTime = 1.8f; S.AdsTime = 0.18f; S.Zoom = 1.15f; S.HipSpread = 3.f; S.AdsSpread = 0.2f; S.RecoilV = 0.45f; S.RecoilH = 0.35f;
			S.MoveSpeed = 1.05f; S.SprintToFire = 0.14f; S.EquipTime = 0.35f;
			FModelParams P; P.RecLen = 20; P.RecH = 7; P.GuardLen = 9; P.GuardH = 5; P.BarrelLen = 6; P.StockStyle = 2; P.StockLen = 18; P.MagStyle = 3; P.MagLen = 18; P.MagDepth = 4;
			P.Hip = FVector(32.f, 12.f, -14.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Steady SMG
			FZSWeaponDef W = MakeWeapon(TEXT("ratchet"), TEXT("Ratchet"), TEXT("Steady, accurate SMG that reaches a little further."), EZSWeaponClass::SMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 29; S.MinDamage = 18; S.RangeStart = 1200; S.RangeEnd = 3000; S.RPM = 650; S.MagSize = 25; S.ReserveMags = 4;
			S.ReloadTime = 1.9f; S.AdsTime = 0.2f; S.Zoom = 1.2f; S.HipSpread = 3.3f; S.AdsSpread = 0.15f; S.RecoilV = 0.45f; S.RecoilH = 0.22f;
			S.MoveSpeed = 1.03f; S.SprintToFire = 0.16f; S.EquipTime = 0.38f;
			FModelParams P; P.RecLen = 22; P.RecH = 7.5f; P.GuardLen = 11; P.GuardH = 5.5f; P.BarrelLen = 7; P.StockStyle = 1; P.StockLen = 16; P.StockH = 7; P.MagLen = 15; P.MagAngle = 18;
			P.Hip = FVector(32.f, 12.f, -14.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // LMG
			FZSWeaponDef W = MakeWeapon(TEXT("bulwark"), TEXT("Bulwark"), TEXT("A hundred rounds of suppression. Slow to aim, impossible to out-shoot."), EZSWeaponClass::LMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 30; S.MinDamage = 24; S.RangeStart = 3000; S.RangeEnd = 6000; S.RPM = 680; S.MagSize = 100; S.ReserveMags = 2;
			S.ReloadTime = 5.f; S.AdsTime = 0.42f; S.Zoom = 1.3f; S.HipSpread = 6.f; S.AdsSpread = 0.12f; S.RecoilV = 0.5f; S.RecoilH = 0.3f;
			S.MoveSpeed = 0.86f; S.SprintToFire = 0.35f; S.EquipTime = 0.7f;
			FModelParams P; P.RecLen = 32; P.RecH = 10; P.RecW = 5.5f; P.GuardLen = 20; P.GuardH = 7; P.GuardW = 6; P.BarrelLen = 18; P.BarrelDia = 3.f; P.MagStyle = 2; P.bBipod = true; P.StockH = 10;
			P.Hip = FVector(36.f, 14.f, -17.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Marksman rifle
			FZSWeaponDef W = MakeWeapon(TEXT("ranger"), TEXT("Ranger DMR"), TEXT("Semi-auto precision. Two to the body, one and a bit to the head."), EZSWeaponClass::Marksman, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 52; S.MinDamage = 42; S.HeadMult = 1.6f; S.RangeStart = 4000; S.RangeEnd = 8000; S.RPM = 320; S.MagSize = 15; S.ReserveMags = 4;
			S.ReloadTime = 2.4f; S.AdsTime = 0.3f; S.Zoom = 1.5f; S.HipSpread = 5.5f; S.AdsSpread = 0.02f; S.RecoilV = 1.6f; S.RecoilH = 0.3f;
			S.MoveSpeed = 0.93f; S.SprintToFire = 0.28f; S.SpreadPerShot = 0.6f;
			FModelParams P; P.RecLen = 30; P.GuardLen = 22; P.BarrelLen = 20; P.StockStyle = 3; P.StockLen = 24; P.MagStyle = 3; P.MagLen = 10;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Sniper
			FZSWeaponDef W = MakeWeapon(TEXT("longshot"), TEXT("Longshot"), TEXT("Bolt-action. One shot to the chest. Patience required."), EZSWeaponClass::Sniper, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 110; S.MinDamage = 95; S.HeadMult = 2.f; S.RangeStart = 6000; S.RangeEnd = 14000; S.RPM = 48; S.MagSize = 5; S.ReserveMags = 5;
			S.ReloadTime = 3.2f; S.AdsTime = 0.45f; S.Zoom = 1.4f; S.HipSpread = 9.f; S.AdsSpread = 0.f; S.RecoilV = 3.5f; S.RecoilH = 0.6f;
			S.MoveSpeed = 0.88f; S.SprintToFire = 0.38f; S.EquipTime = 0.7f; S.SpreadPerShot = 2.f;
			FModelParams P; P.RecLen = 30; P.RecH = 7.5f; P.GuardLen = 26; P.GuardH = 5.5f; P.BarrelLen = 26; P.BarrelDia = 2.4f; P.StockStyle = 3; P.StockLen = 28; P.StockH = 9; P.MagStyle = 3; P.MagLen = 7; P.bBolt = true;
			P.Hip = FVector(36.f, 14.f, -16.f);
			W.Model = BuildModel(P);
			W.DefaultAttachments = { FName(TEXT("scope8x")) };
			Out.Add(W);
		}
		{ // Shotgun
			FZSWeaponDef W = MakeWeapon(TEXT("breacher"), TEXT("Breacher"), TEXT("Pump-action. Point blank, game over."), EZSWeaponClass::Shotgun, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Pellets = 8; S.PelletSpread = 5.f;
			S.Damage = 22; S.MinDamage = 5; S.HeadMult = 1.25f; S.RangeStart = 500; S.RangeEnd = 1600; S.RPM = 75; S.MagSize = 6; S.ReserveMags = 4;
			S.ReloadTime = 3.f; S.AdsTime = 0.25f; S.Zoom = 1.1f; S.HipSpread = 2.5f; S.AdsSpread = 0.f; S.RecoilV = 2.5f; S.RecoilH = 0.5f;
			S.MoveSpeed = 0.97f; S.SprintToFire = 0.2f; S.MaxRange = 6000.f;
			FModelParams P; P.RecLen = 22; P.RecH = 7; P.GuardLen = 10; P.GuardH = 4; P.BarrelLen = 22; P.BarrelDia = 3.f; P.MagStyle = 1; P.bPump = true; P.StockStyle = 3; P.StockLen = 22;
			W.Model = BuildModel(P);
			Out.Add(W);
		}

		{ // Fast, light assault rifle
			FZSWeaponDef W = MakeWeapon(TEXT("mako"), TEXT("Mako"), TEXT("Quick-firing, low-kick rifle. Lasers at mid range, falls off further out."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 25; S.MinDamage = 17; S.RangeStart = 2200; S.RangeEnd = 4500; S.RPM = 820; S.MagSize = 35; S.ReserveMags = 4;
			S.ReloadTime = 2.f; S.AdsTime = 0.24f; S.Zoom = 1.25f; S.HipSpread = 4.2f; S.AdsSpread = 0.1f; S.RecoilV = 0.42f; S.RecoilH = 0.2f;
			S.MoveSpeed = 0.97f; S.SprintToFire = 0.2f;
			FModelParams P; P.RecLen = 25; P.RecH = 7.5f; P.GuardLen = 20; P.GuardH = 5.5f; P.BarrelLen = 10; P.StockStyle = 2; P.MagLen = 17; P.MagAngle = 16;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Heavy battle rifle
			FZSWeaponDef W = MakeWeapon(TEXT("grizzly"), TEXT("Grizzly"), TEXT("Big-calibre battle rifle. Three hits anywhere, but it bucks like a mule."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 40; S.MinDamage = 30; S.RangeStart = 3200; S.RangeEnd = 6500; S.RPM = 520; S.MagSize = 20; S.ReserveMags = 4;
			S.ReloadTime = 2.5f; S.AdsTime = 0.31f; S.Zoom = 1.3f; S.HipSpread = 5.5f; S.AdsSpread = 0.1f; S.RecoilV = 0.95f; S.RecoilH = 0.3f;
			S.MoveSpeed = 0.92f; S.SprintToFire = 0.27f; S.EquipTime = 0.55f;
			FModelParams P; P.RecLen = 31; P.RecH = 9; P.RecW = 5; P.GuardLen = 18; P.GuardH = 7; P.BarrelLen = 18; P.BarrelDia = 2.8f; P.StockStyle = 3; P.StockLen = 24; P.MagStyle = 3; P.MagLen = 12; P.MagDepth = 8;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Two-round burst rifle
			FZSWeaponDef W = MakeWeapon(TEXT("paladin"), TEXT("Paladin"), TEXT("Two-round burst. Land two bursts and it is over, at almost any range."), EZSWeaponClass::AssaultRifle, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Burst; S.BurstCount = 2; S.BurstDelay = 0.16f;
			S.Damage = 36; S.MinDamage = 27; S.RangeStart = 3800; S.RangeEnd = 7000; S.RPM = 1000; S.MagSize = 26; S.ReserveMags = 4;
			S.ReloadTime = 2.2f; S.AdsTime = 0.26f; S.Zoom = 1.3f; S.HipSpread = 4.5f; S.AdsSpread = 0.07f; S.RecoilV = 0.5f; S.RecoilH = 0.12f;
			S.MoveSpeed = 0.95f;
			FModelParams P; P.RecLen = 27; P.RecH = 8; P.GuardLen = 21; P.GuardH = 6; P.BarrelLen = 13; P.StockStyle = 1; P.StockLen = 20; P.MagStyle = 3; P.MagLen = 15;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Bullet hose SMG
			FZSWeaponDef W = MakeWeapon(TEXT("wasp"), TEXT("Wasp"), TEXT("Absurd fire rate, tiny range. Win every corner, lose every hallway."), EZSWeaponClass::SMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 19; S.MinDamage = 11; S.RangeStart = 700; S.RangeEnd = 1800; S.RPM = 1100; S.MagSize = 40; S.ReserveMags = 4;
			S.ReloadTime = 1.9f; S.AdsTime = 0.17f; S.Zoom = 1.12f; S.HipSpread = 2.6f; S.AdsSpread = 0.25f; S.RecoilV = 0.38f; S.RecoilH = 0.42f;
			S.MoveSpeed = 1.06f; S.SprintToFire = 0.12f; S.EquipTime = 0.33f;
			FModelParams P; P.RecLen = 18; P.RecH = 7; P.GuardLen = 7; P.GuardH = 5; P.BarrelLen = 5; P.StockStyle = 0; P.MagStyle = 3; P.MagLen = 20; P.MagDepth = 4;
			P.Hip = FVector(31.f, 12.f, -14.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Drum SMG
			FZSWeaponDef W = MakeWeapon(TEXT("buzzsaw"), TEXT("Buzzsaw"), TEXT("Sixty-round drum. Keep the trigger down and keep moving."), EZSWeaponClass::SMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 23; S.MinDamage = 15; S.RangeStart = 1000; S.RangeEnd = 2600; S.RPM = 760; S.MagSize = 60; S.ReserveMags = 3;
			S.ReloadTime = 3.f; S.AdsTime = 0.23f; S.Zoom = 1.15f; S.HipSpread = 3.4f; S.AdsSpread = 0.18f; S.RecoilV = 0.42f; S.RecoilH = 0.28f;
			S.MoveSpeed = 1.01f; S.SprintToFire = 0.17f; S.EquipTime = 0.42f;
			FModelParams P; P.RecLen = 22; P.RecH = 8; P.GuardLen = 12; P.GuardH = 6; P.BarrelLen = 7; P.StockStyle = 3; P.StockLen = 18; P.MagStyle = 2;
			P.Hip = FVector(33.f, 13.f, -15.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Burst SMG
			FZSWeaponDef W = MakeWeapon(TEXT("lynx"), TEXT("Lynx"), TEXT("Three-round burst SMG. Fastest kill up close if every burst lands."), EZSWeaponClass::SMG, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Burst; S.BurstCount = 3; S.BurstDelay = 0.14f;
			S.Damage = 27; S.MinDamage = 17; S.RangeStart = 1300; S.RangeEnd = 3000; S.RPM = 1150; S.MagSize = 30; S.ReserveMags = 4;
			S.ReloadTime = 1.9f; S.AdsTime = 0.19f; S.Zoom = 1.18f; S.HipSpread = 3.f; S.AdsSpread = 0.12f; S.RecoilV = 0.4f; S.RecoilH = 0.18f;
			S.MoveSpeed = 1.04f; S.SprintToFire = 0.14f; S.EquipTime = 0.36f;
			FModelParams P; P.RecLen = 21; P.RecH = 8.5f; P.GuardLen = 10; P.GuardH = 6; P.BarrelLen = 6; P.StockStyle = 2; P.StockLen = 17; P.MagStyle = 3; P.MagLen = 16; P.MagDepth = 4.5f;
			P.Hip = FVector(32.f, 12.f, -14.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Heavy LMG
			FZSWeaponDef W = MakeWeapon(TEXT("rhino"), TEXT("Rhino"), TEXT("Slow, brutal machine gun. Three hits, any range, through anything."), EZSWeaponClass::LMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 40; S.MinDamage = 33; S.RangeStart = 3500; S.RangeEnd = 7000; S.RPM = 540; S.MagSize = 60; S.ReserveMags = 3;
			S.ReloadTime = 5.4f; S.AdsTime = 0.46f; S.Zoom = 1.3f; S.HipSpread = 6.5f; S.AdsSpread = 0.12f; S.RecoilV = 0.7f; S.RecoilH = 0.32f;
			S.MoveSpeed = 0.84f; S.SprintToFire = 0.38f; S.EquipTime = 0.75f;
			FModelParams P; P.RecLen = 34; P.RecH = 11; P.RecW = 6; P.GuardLen = 18; P.GuardH = 8; P.GuardW = 6.5f; P.BarrelLen = 20; P.BarrelDia = 3.4f; P.MagStyle = 2; P.bBipod = true; P.StockStyle = 1; P.StockH = 10;
			P.Hip = FVector(36.f, 14.f, -17.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Fast LMG
			FZSWeaponDef W = MakeWeapon(TEXT("sawtooth"), TEXT("Sawtooth"), TEXT("A hundred and twenty rounds at a frightening rate. Wrestle it and it wins fights."), EZSWeaponClass::LMG, false);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 26; S.MinDamage = 20; S.RangeStart = 2600; S.RangeEnd = 5200; S.RPM = 860; S.MagSize = 120; S.ReserveMags = 2;
			S.ReloadTime = 5.8f; S.AdsTime = 0.44f; S.Zoom = 1.25f; S.HipSpread = 6.f; S.AdsSpread = 0.15f; S.RecoilV = 0.55f; S.RecoilH = 0.45f;
			S.MoveSpeed = 0.86f; S.SprintToFire = 0.36f; S.EquipTime = 0.7f;
			FModelParams P; P.RecLen = 32; P.RecH = 10; P.RecW = 5.5f; P.GuardLen = 22; P.GuardH = 6; P.GuardW = 6; P.BarrelLen = 16; P.BarrelDia = 2.8f; P.MagStyle = 2; P.StockStyle = 2; P.StockLen = 20;
			P.Hip = FVector(36.f, 14.f, -17.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Fast marksman rifle
			FZSWeaponDef W = MakeWeapon(TEXT("arbiter"), TEXT("Arbiter"), TEXT("Quick semi-auto marksman rifle. Three to the body, tap as fast as you dare."), EZSWeaponClass::Marksman, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 42; S.MinDamage = 36; S.HeadMult = 1.6f; S.RangeStart = 4500; S.RangeEnd = 9000; S.RPM = 450; S.MagSize = 20; S.ReserveMags = 4;
			S.ReloadTime = 2.3f; S.AdsTime = 0.28f; S.Zoom = 1.5f; S.HipSpread = 5.f; S.AdsSpread = 0.03f; S.RecoilV = 1.1f; S.RecoilH = 0.25f;
			S.MoveSpeed = 0.94f; S.SprintToFire = 0.26f; S.SpreadPerShot = 0.5f;
			FModelParams P; P.RecLen = 29; P.RecH = 8; P.GuardLen = 24; P.GuardH = 5.5f; P.BarrelLen = 16; P.StockStyle = 1; P.StockLen = 22; P.MagStyle = 3; P.MagLen = 12;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Lever action
			FZSWeaponDef W = MakeWeapon(TEXT("frontier"), TEXT("Frontier"), TEXT("Lever-action. Headshots kill in one, body shots in two."), EZSWeaponClass::Marksman, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 75; S.MinDamage = 58; S.HeadMult = 1.8f; S.RangeStart = 4000; S.RangeEnd = 8000; S.RPM = 105; S.MagSize = 8; S.ReserveMags = 4;
			S.ReloadTime = 3.f; S.AdsTime = 0.28f; S.Zoom = 1.45f; S.HipSpread = 4.5f; S.AdsSpread = 0.02f; S.RecoilV = 2.2f; S.RecoilH = 0.4f;
			S.MoveSpeed = 0.96f; S.SprintToFire = 0.22f; S.SpreadPerShot = 1.2f;
			FModelParams P; P.RecLen = 24; P.RecH = 7; P.GuardLen = 18; P.GuardH = 4.5f; P.BarrelLen = 24; P.BarrelDia = 2.2f; P.StockStyle = 3; P.StockLen = 24; P.MagStyle = 1; P.bBolt = true;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Semi-auto sniper
			FZSWeaponDef W = MakeWeapon(TEXT("vulture"), TEXT("Vulture"), TEXT("Semi-auto sniper. Two to the body, or one to the head, with fast follow-ups."), EZSWeaponClass::Sniper, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 85; S.MinDamage = 70; S.HeadMult = 2.f; S.RangeStart = 6000; S.RangeEnd = 12000; S.RPM = 150; S.MagSize = 8; S.ReserveMags = 4;
			S.ReloadTime = 3.f; S.AdsTime = 0.42f; S.Zoom = 1.4f; S.HipSpread = 8.f; S.AdsSpread = 0.f; S.RecoilV = 2.6f; S.RecoilH = 0.5f;
			S.MoveSpeed = 0.89f; S.SprintToFire = 0.35f; S.EquipTime = 0.65f; S.SpreadPerShot = 1.6f;
			FModelParams P; P.RecLen = 32; P.RecH = 8.5f; P.GuardLen = 24; P.GuardH = 6; P.BarrelLen = 22; P.BarrelDia = 2.6f; P.StockStyle = 1; P.StockLen = 26; P.StockH = 9; P.MagStyle = 3; P.MagLen = 10;
			P.Hip = FVector(36.f, 14.f, -16.f);
			W.Model = BuildModel(P);
			W.DefaultAttachments = { FName(TEXT("scope8x")) };
			Out.Add(W);
		}
		{ // Light bolt action
			FZSWeaponDef W = MakeWeapon(TEXT("quickdraw"), TEXT("Quickdraw"), TEXT("Light bolt-action for aggressive snipers. Fast to aim, one shot above the waist."), EZSWeaponClass::Sniper, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 100; S.MinDamage = 85; S.HeadMult = 1.6f; S.RangeStart = 5000; S.RangeEnd = 10000; S.RPM = 60; S.MagSize = 4; S.ReserveMags = 6;
			S.ReloadTime = 2.6f; S.AdsTime = 0.33f; S.Zoom = 1.4f; S.HipSpread = 7.f; S.AdsSpread = 0.f; S.RecoilV = 3.f; S.RecoilH = 0.5f;
			S.MoveSpeed = 0.93f; S.SprintToFire = 0.28f; S.EquipTime = 0.55f; S.SpreadPerShot = 2.f;
			FModelParams P; P.RecLen = 26; P.RecH = 7; P.GuardLen = 20; P.GuardH = 5; P.BarrelLen = 20; P.BarrelDia = 2.2f; P.StockStyle = 2; P.StockLen = 22; P.MagStyle = 3; P.MagLen = 6; P.bBolt = true;
			W.Model = BuildModel(P);
			W.DefaultAttachments = { FName(TEXT("scope3x")) };
			Out.Add(W);
		}
		{ // Auto shotgun
			FZSWeaponDef W = MakeWeapon(TEXT("thumper"), TEXT("Thumper"), TEXT("Fully automatic shotgun with a ten-shell box. Room clearer."), EZSWeaponClass::Shotgun, false);
			FZSWeaponStats& S = W.Stats;
			S.Pellets = 8; S.PelletSpread = 6.f;
			S.Damage = 14; S.MinDamage = 4; S.HeadMult = 1.2f; S.RangeStart = 400; S.RangeEnd = 1300; S.RPM = 260; S.MagSize = 10; S.ReserveMags = 3;
			S.ReloadTime = 2.8f; S.AdsTime = 0.27f; S.Zoom = 1.1f; S.HipSpread = 2.8f; S.AdsSpread = 0.f; S.RecoilV = 1.6f; S.RecoilH = 0.6f;
			S.MoveSpeed = 0.96f; S.SprintToFire = 0.22f; S.MaxRange = 5000.f;
			FModelParams P; P.RecLen = 24; P.RecH = 8.5f; P.GuardLen = 12; P.GuardH = 6; P.BarrelLen = 16; P.BarrelDia = 3.2f; P.MagStyle = 3; P.MagLen = 12; P.MagDepth = 9; P.StockStyle = 1; P.StockLen = 20;
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Double barrel
			FZSWeaponDef W = MakeWeapon(TEXT("doublecross"), TEXT("Double Cross"), TEXT("Two barrels, two chances. Both together will drop anyone in reach."), EZSWeaponClass::Shotgun, false);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Pellets = 8; S.PelletSpread = 6.5f;
			S.Damage = 28; S.MinDamage = 6; S.HeadMult = 1.25f; S.RangeStart = 450; S.RangeEnd = 1500; S.RPM = 400; S.MagSize = 2; S.ReserveMags = 10;
			S.ReloadTime = 2.4f; S.AdsTime = 0.24f; S.Zoom = 1.1f; S.HipSpread = 2.6f; S.AdsSpread = 0.f; S.RecoilV = 3.f; S.RecoilH = 0.7f;
			S.MoveSpeed = 0.98f; S.SprintToFire = 0.18f; S.MaxRange = 6000.f;
			FModelParams P; P.RecLen = 18; P.RecH = 7; P.GuardLen = 14; P.GuardH = 4; P.BarrelLen = 26; P.BarrelDia = 3.4f; P.MagStyle = 1; P.StockStyle = 3; P.StockLen = 24;
			W.Model = BuildModel(P);
			Out.Add(W);
		}

		// Secondaries
		{
			FZSWeaponDef W = MakeWeapon(TEXT("viper"), TEXT("Pit Viper"), TEXT("Dependable semi-auto sidearm."), EZSWeaponClass::Pistol, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 30; S.MinDamage = 18; S.RangeStart = 1500; S.RangeEnd = 3000; S.RPM = 420; S.MagSize = 12; S.ReserveMags = 4;
			S.ReloadTime = 1.4f; S.AdsTime = 0.15f; S.Zoom = 1.15f; S.HipSpread = 2.5f; S.AdsSpread = 0.1f; S.RecoilV = 0.8f; S.RecoilH = 0.3f;
			S.MoveSpeed = 1.06f; S.SprintToFire = 0.1f; S.EquipTime = 0.3f;
			FModelParams P; P.bPistol = true; P.RecLen = 20; P.Hip = FVector(30.f, 11.f, -13.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{
			FZSWeaponDef W = MakeWeapon(TEXT("stinger"), TEXT("Stinger"), TEXT("Full-auto machine pistol. Empties fast, hits fast."), EZSWeaponClass::Pistol, true);
			FZSWeaponStats& S = W.Stats;
			S.Damage = 20; S.MinDamage = 12; S.RangeStart = 800; S.RangeEnd = 2000; S.RPM = 1000; S.MagSize = 20; S.ReserveMags = 4;
			S.ReloadTime = 1.6f; S.AdsTime = 0.16f; S.Zoom = 1.1f; S.HipSpread = 3.f; S.AdsSpread = 0.3f; S.RecoilV = 0.5f; S.RecoilH = 0.45f;
			S.MoveSpeed = 1.06f; S.SprintToFire = 0.1f; S.EquipTime = 0.3f;
			FModelParams P; P.bPistol = true; P.RecLen = 24; P.Hip = FVector(30.f, 11.f, -13.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{
			FZSWeaponDef W = MakeWeapon(TEXT("thunderclap"), TEXT("Thunderclap"), TEXT("Six shots of hand cannon. Two to drop."), EZSWeaponClass::Pistol, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 60; S.MinDamage = 40; S.RangeStart = 1800; S.RangeEnd = 3500; S.RPM = 160; S.MagSize = 6; S.ReserveMags = 5;
			S.ReloadTime = 2.5f; S.AdsTime = 0.18f; S.Zoom = 1.2f; S.HipSpread = 3.f; S.AdsSpread = 0.05f; S.RecoilV = 2.2f; S.RecoilH = 0.5f;
			S.MoveSpeed = 1.04f; S.SprintToFire = 0.12f; S.EquipTime = 0.35f; S.SpreadPerShot = 1.f;
			FModelParams P; P.bPistol = true; P.bRevolver = true; P.BarrelLen = 12; P.Hip = FVector(30.f, 11.f, -13.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{
			FZSWeaponDef W = MakeWeapon(TEXT("rattler"), TEXT("Rattler"), TEXT("Three-round burst pistol. A primary in disguise up close."), EZSWeaponClass::Pistol, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Burst; S.BurstCount = 3; S.BurstDelay = 0.2f;
			S.Damage = 26; S.MinDamage = 16; S.RangeStart = 1000; S.RangeEnd = 2400; S.RPM = 1000; S.MagSize = 18; S.ReserveMags = 4;
			S.ReloadTime = 1.5f; S.AdsTime = 0.15f; S.Zoom = 1.12f; S.HipSpread = 2.8f; S.AdsSpread = 0.15f; S.RecoilV = 0.6f; S.RecoilH = 0.3f;
			S.MoveSpeed = 1.06f; S.SprintToFire = 0.1f; S.EquipTime = 0.3f;
			FModelParams P; P.bPistol = true; P.RecLen = 22; P.Hip = FVector(30.f, 11.f, -13.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{
			FZSWeaponDef W = MakeWeapon(TEXT("ace"), TEXT("Ace .50"), TEXT("Heavy semi-auto pistol. Seven big rounds, two to the head."), EZSWeaponClass::Pistol, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.Damage = 50; S.MinDamage = 34; S.HeadMult = 1.5f; S.RangeStart = 1600; S.RangeEnd = 3200; S.RPM = 240; S.MagSize = 7; S.ReserveMags = 5;
			S.ReloadTime = 1.8f; S.AdsTime = 0.18f; S.Zoom = 1.18f; S.HipSpread = 3.f; S.AdsSpread = 0.06f; S.RecoilV = 1.7f; S.RecoilH = 0.45f;
			S.MoveSpeed = 1.04f; S.SprintToFire = 0.12f; S.EquipTime = 0.34f; S.SpreadPerShot = 0.9f;
			FModelParams P; P.bPistol = true; P.RecLen = 26; P.Hip = FVector(30.f, 11.f, -13.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		{ // Rocket launcher
			FZSWeaponDef W = MakeWeapon(TEXT("sledge"), TEXT("Sledge RPG"), TEXT("Straight-flying rocket. A direct hit kills, the blast does the rest. Mind your own feet."), EZSWeaponClass::Launcher, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.bProjectile = true; S.ProjectileSpeed = 4200.f; S.ProjectileGravity = 0.f; S.BlastRadius = 480.f;
			S.Damage = 170; S.MinDamage = 170; S.RangeStart = 20000; S.RangeEnd = 20000; S.RPM = 40; S.MagSize = 1; S.ReserveMags = 2;
			S.ReloadTime = 3.f; S.AdsTime = 0.45f; S.Zoom = 1.2f; S.HipSpread = 3.f; S.AdsSpread = 0.f; S.RecoilV = 3.f; S.RecoilH = 0.5f;
			S.MoveSpeed = 0.9f; S.SprintToFire = 0.4f; S.EquipTime = 0.8f;
			W.Model = BuildLauncherModel();
			Out.Add(W);
		}
		{ // Grenade launcher
			FZSWeaponDef W = MakeWeapon(TEXT("popper"), TEXT("Popper GL"), TEXT("Lobs explosive rounds in an arc. Great for flushing campers out of windows."), EZSWeaponClass::Launcher, true);
			FZSWeaponStats& S = W.Stats;
			S.FireMode = EZSFireMode::Semi;
			S.bProjectile = true; S.ProjectileSpeed = 2600.f; S.ProjectileGravity = 0.8f; S.BlastRadius = 380.f;
			S.Damage = 130; S.MinDamage = 130; S.RangeStart = 20000; S.RangeEnd = 20000; S.RPM = 70; S.MagSize = 1; S.ReserveMags = 4;
			S.ReloadTime = 1.8f; S.AdsTime = 0.3f; S.Zoom = 1.15f; S.HipSpread = 2.f; S.AdsSpread = 0.f; S.RecoilV = 2.f; S.RecoilH = 0.4f;
			S.MoveSpeed = 0.95f; S.SprintToFire = 0.25f; S.EquipTime = 0.55f;
			FModelParams P; P.RecLen = 18; P.RecH = 8; P.GuardLen = 12; P.GuardH = 5; P.BarrelLen = 10; P.BarrelDia = 5.5f; P.MagStyle = 1; P.StockStyle = 2; P.StockLen = 18;
			P.Hip = FVector(33.f, 13.f, -15.f);
			W.Model = BuildModel(P);
			Out.Add(W);
		}
		return Out;
	}

	// ---------------------------------------------------------------- attachments

	FZSAttachmentDef MakeAttachment(const TCHAR* Id, const TCHAR* Name, EZSSlot Slot, uint32 Mask)
	{
		FZSAttachmentDef Def;
		Def.Id = FName(Id);
		Def.Name = Name;
		Def.Slot = Slot;
		Def.ClassMask = Mask;
		return Def;
	}

	TArray<FZSAttachmentDef> BuildAttachments()
	{
		TArray<FZSAttachmentDef> Out;

		// Muzzle -----------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("suppressor"), TEXT("Monolith Suppressor"), EZSSlot::Muzzle, MaskAll);
			A.Mods.bSuppress = true; A.Mods.Range = 1.05f; A.Mods.Ads = 1.06f; A.Mods.RecoilV = 0.95f;
			A.Parts.Add(CylX(FVector(9.f, 0.f, 0.f), 18.f, 4.2f, EZSRole::Metal));
			A.Parts.Add(CylX(FVector(17.f, 0.f, 0.f), 2.f, 4.6f, EZSRole::Accent));
			A.Extend = 18.f;
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("compensator"), TEXT("Kickback Compensator"), EZSSlot::Muzzle, MaskAll);
			A.Mods.RecoilV = 0.82f; A.Mods.RecoilH = 1.1f; A.Mods.Ads = 1.03f;
			A.Parts.Add(Box(FVector(3.f, 0.f, 0.f), FVector(6.f, 3.4f, 3.4f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(3.f, 0.f, 1.8f), FVector(4.f, 1.2f, 0.4f), EZSRole::Accent));
			A.Extend = 6.f;
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("flashhider"), TEXT("Flash Guard"), EZSSlot::Muzzle, MaskAll);
			A.Mods.RecoilH = 0.8f;
			A.Parts.Add(CylX(FVector(2.5f, 0.f, 0.f), 5.f, 2.9f, EZSRole::Metal));
			A.Extend = 5.f;
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("muzzlebrake"), TEXT("Brakeline Brake"), EZSSlot::Muzzle, MaskPrimary);
			A.Mods.RecoilV = 0.88f; A.Mods.RecoilH = 0.9f; A.Mods.Ads = 1.05f;
			A.Parts.Add(Box(FVector(4.f, 0.f, 0.f), FVector(8.f, 4.6f, 3.f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(4.f, 0.f, 0.f), FVector(1.f, 5.2f, 1.f), EZSRole::Accent));
			A.Extend = 8.f;
			Out.Add(A);
		}

		// Barrel -----------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("longbarrel"), TEXT("Longreach Barrel"), EZSSlot::Barrel, MaskPrimary & ~MaskShotgun);
			A.Mods.Range = 1.3f; A.Mods.Ads = 1.12f; A.Mods.Move = 0.97f; A.Mods.RecoilV = 0.93f;
			A.Parts.Add(CylX(FVector(7.f, 0.f, 0.f), 14.f, 2.3f, EZSRole::Metal));
			A.Parts.Add(Box(FVector(3.f, 0.f, 0.f), FVector(6.f, 3.6f, 3.6f), EZSRole::Accent));
			A.Extend = 14.f;
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("shortbarrel"), TEXT("Stubby Barrel"), EZSSlot::Barrel, MaskPrimary);
			A.Mods.Range = 0.8f; A.Mods.Ads = 0.88f; A.Mods.HipSpread = 0.85f; A.Mods.Move = 1.02f;
			A.Parts.Add(Box(FVector(1.5f, 0.f, 0.f), FVector(3.f, 3.6f, 3.6f), EZSRole::Accent));
			A.Extend = 2.f;
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("heavybarrel"), TEXT("Bruiser Heavy Barrel"), EZSSlot::Barrel, MaskPrimary);
			A.Mods.RecoilV = 0.85f; A.Mods.Range = 1.15f; A.Mods.Ads = 1.15f; A.Mods.Move = 0.95f;
			A.Parts.Add(CylX(FVector(5.f, 0.f, 0.f), 10.f, 3.6f, EZSRole::Metal));
			A.Parts.Add(Box(FVector(2.f, 0.f, 2.f), FVector(4.f, 1.2f, 1.2f), EZSRole::Accent));
			A.Extend = 10.f;
			Out.Add(A);
		}

		// Optic ------------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("reddot"), TEXT("Pip Reflex"), EZSSlot::Optic, (MaskAll & ~MaskSniper) | MaskLauncher);
			A.SightZ = 3.2f; A.Zoom = 1.3f; A.EyeRelief = 22.f;
			A.Parts.Add(Box(FVector(0.f, 0.f, 0.6f), FVector(5.f, 3.f, 1.2f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(1.2f, 1.7f, 3.f), FVector(1.2f, 0.5f, 4.2f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(1.2f, -1.7f, 3.f), FVector(1.2f, 0.5f, 4.2f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(1.2f, 0.f, 5.3f), FVector(1.2f, 3.9f, 0.6f), EZSRole::Polymer));
			A.Parts.Add(Ball(FVector(1.6f, 0.f, 3.2f), FVector(0.32f), EZSRole::Red));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("holo"), TEXT("Halo Holographic"), EZSSlot::Optic, MaskPrimary & ~MaskSniper);
			A.SightZ = 3.8f; A.Zoom = 1.4f; A.EyeRelief = 22.f; A.Mods.Ads = 1.02f;
			A.Parts.Add(Box(FVector(0.f, 0.f, 0.8f), FVector(7.f, 3.6f, 1.6f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(1.f, 2.2f, 3.8f), FVector(4.f, 0.6f, 5.6f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(1.f, -2.2f, 3.8f), FVector(4.f, 0.6f, 5.6f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(1.f, 0.f, 6.8f), FVector(4.f, 5.f, 0.6f), EZSRole::Polymer));
			A.Parts.Add(Ball(FVector(2.5f, 0.f, 3.8f), FVector(0.22f), EZSRole::Red));
			A.Parts.Add(Box(FVector(2.5f, 0.f, 4.45f), FVector(0.1f, 0.12f, 0.6f), EZSRole::Red));
			A.Parts.Add(Box(FVector(2.5f, 0.f, 3.15f), FVector(0.1f, 0.12f, 0.6f), EZSRole::Red));
			A.Parts.Add(Box(FVector(2.5f, 0.65f, 3.8f), FVector(0.1f, 0.6f, 0.12f), EZSRole::Red));
			A.Parts.Add(Box(FVector(2.5f, -0.65f, 3.8f), FVector(0.1f, 0.6f, 0.12f), EZSRole::Red));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("scope3x"), TEXT("Vista 3x"), EZSSlot::Optic, MaskPrimary);
			A.SightZ = 4.6f; A.Zoom = 2.6f; A.EyeRelief = 10.f; A.Mods.Ads = 1.12f; A.Mods.Move = 0.99f;
			A.Parts.Add(Box(FVector(-2.f, 0.f, 1.2f), FVector(1.6f, 2.6f, 2.4f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(3.f, 0.f, 1.2f), FVector(1.6f, 2.6f, 2.4f), EZSRole::Metal));
			AddTube(A.Parts, FVector(0.5f, 0.f, 4.6f), 13.f, 2.f, 0.35f, EZSRole::Camo);
			AddTube(A.Parts, FVector(6.5f, 0.f, 4.6f), 2.f, 2.4f, 0.5f, EZSRole::Metal);
			A.Parts.Add(Box(FVector(7.2f, 0.f, 4.6f), FVector(0.1f, 3.8f, 0.08f), EZSRole::Polymer));
			A.Parts.Add(Box(FVector(7.2f, 0.f, 4.6f), FVector(0.1f, 0.08f, 3.8f), EZSRole::Polymer));
			A.Parts.Add(Ball(FVector(7.1f, 0.f, 4.6f), FVector(0.14f), EZSRole::Red));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("scope8x"), TEXT("Hawkeye 8x"), EZSSlot::Optic, MaskSniper | MaskDMR);
			A.SightZ = 5.2f; A.Zoom = 6.f; A.EyeRelief = 8.f; A.bScope = true; A.Mods.Ads = 1.18f; A.Mods.Move = 0.98f;
			A.Parts.Add(Box(FVector(-3.f, 0.f, 1.4f), FVector(1.6f, 2.6f, 2.8f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(4.f, 0.f, 1.4f), FVector(1.6f, 2.6f, 2.8f), EZSRole::Metal));
			AddTube(A.Parts, FVector(0.5f, 0.f, 5.2f), 20.f, 2.3f, 0.4f, EZSRole::Camo);
			AddTube(A.Parts, FVector(10.f, 0.f, 5.2f), 4.f, 3.2f, 0.5f, EZSRole::Metal);
			Out.Add(A);
		}

		// Underbarrel ------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("vgrip"), TEXT("Steadfast Vertical Grip"), EZSSlot::Underbarrel, MaskPrimary);
			A.Mods.RecoilV = 0.85f; A.Mods.Ads = 1.03f;
			A.Parts.Add(CylZ(FVector(0.f, 0.f, -4.5f), 9.f, 2.8f, EZSRole::Polymer));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("agrip"), TEXT("Swift Angled Grip"), EZSSlot::Underbarrel, MaskPrimary);
			A.Mods.Ads = 0.9f; A.Mods.RecoilV = 0.96f;
			A.Parts.Add(Box(FVector(0.f, 0.f, -2.2f), FVector(7.f, 2.4f, 3.2f), EZSRole::Polymer, FRotator(25.f, 0.f, 0.f)));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("laser"), TEXT("Tac Laser"), EZSSlot::Underbarrel, MaskAll);
			A.Mods.HipSpread = 0.65f; A.Mods.Ads = 0.95f;
			A.Parts.Add(Box(FVector(0.f, 0.f, -1.8f), FVector(5.f, 2.4f, 2.4f), EZSRole::Polymer));
			A.Parts.Add(Ball(FVector(2.6f, 0.f, -1.8f), FVector(1.1f), EZSRole::Red));
			Out.Add(A);
		}

		// Magazine ---------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("extmag"), TEXT("Extended Mag"), EZSSlot::Magazine, MaskAR | MaskSMG | MaskDMR | MaskSniper | MaskPistol);
			A.Mods.Mag = 1.5f; A.Mods.Reload = 1.12f; A.Mods.Ads = 1.05f; A.Mods.Move = 0.99f;
			A.Parts.Add(Box(FVector(1.f, 0.f, -12.f), FVector(6.5f, 3.2f, 24.f), EZSRole::Polymer, FRotator(10.f, 0.f, 0.f)));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("fastmag"), TEXT("Jungle Quick Mag"), EZSSlot::Magazine, MaskAR | MaskSMG | MaskDMR);
			A.Mods.Reload = 0.7f;
			A.Parts.Add(Box(FVector(1.f, 0.f, -8.f), FVector(6.5f, 3.2f, 16.f), EZSRole::Polymer, FRotator(12.f, 0.f, 0.f)));
			A.Parts.Add(Box(FVector(1.f, 3.3f, -8.f), FVector(6.5f, 3.2f, 16.f), EZSRole::Polymer, FRotator(12.f, 0.f, 0.f)));
			A.Parts.Add(Box(FVector(0.f, 1.65f, -8.f), FVector(7.5f, 7.f, 2.f), EZSRole::Accent, FRotator(12.f, 0.f, 0.f)));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("drum"), TEXT("Thunder Drum"), EZSSlot::Magazine, MaskAR | MaskSMG);
			A.Mods.Mag = 2.f; A.Mods.Reload = 1.4f; A.Mods.Ads = 1.15f; A.Mods.Move = 0.95f;
			A.Parts.Add(Box(FVector(0.f, 0.f, -3.f), FVector(5.f, 3.f, 6.f), EZSRole::Polymer));
			A.Parts.Add(CylY(FVector(0.f, 0.f, -9.f), 5.f, 12.f, EZSRole::Accent));
			Out.Add(A);
		}

		// Stock ------------------------------------------------------------
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("nostock"), TEXT("No Stock"), EZSSlot::Stock, MaskPrimary & ~MaskSniper);
			A.Mods.Ads = 0.8f; A.Mods.Move = 1.05f; A.Mods.SprintToFire = 0.85f; A.Mods.RecoilV = 1.25f; A.Mods.RecoilH = 1.2f;
			A.Parts.Add(Box(FVector(-0.5f, 0.f, 0.f), FVector(1.f, 3.f, 4.f), EZSRole::Metal));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("lightstock"), TEXT("Featherweight Stock"), EZSSlot::Stock, MaskPrimary);
			A.Mods.Move = 1.03f; A.Mods.SprintToFire = 0.9f; A.Mods.Ads = 0.95f; A.Mods.RecoilV = 1.05f;
			A.Parts.Add(Box(FVector(-9.f, 0.f, 2.f), FVector(18.f, 1.4f, 1.4f), EZSRole::Metal));
			A.Parts.Add(Box(FVector(-9.f, 0.f, -2.5f), FVector(18.f, 1.4f, 1.4f), EZSRole::Metal, FRotator(-12.f, 0.f, 0.f)));
			A.Parts.Add(Box(FVector(-18.f, 0.f, -0.5f), FVector(1.6f, 3.4f, 8.f), EZSRole::Polymer));
			Out.Add(A);
		}
		{
			FZSAttachmentDef A = MakeAttachment(TEXT("heavystock"), TEXT("Anchor Padded Stock"), EZSSlot::Stock, MaskPrimary);
			A.Mods.RecoilV = 0.88f; A.Mods.RecoilH = 0.9f; A.Mods.Ads = 1.08f; A.Mods.Move = 0.98f;
			A.Parts.Add(Box(FVector(-11.f, 0.f, -0.5f), FVector(22.f, 4.4f, 9.f), EZSRole::Camo));
			A.Parts.Add(Box(FVector(-23.f, 0.f, -0.5f), FVector(2.5f, 4.8f, 10.f), EZSRole::Accent));
			A.Parts.Add(Box(FVector(-12.f, 0.f, 4.6f), FVector(10.f, 3.4f, 1.6f), EZSRole::Polymer));
			Out.Add(A);
		}
		return Out;
	}

	TArray<FZSCamo> BuildCamos()
	{
		return {
			{ TEXT("Factory"),        FLinearColor(0.20f, 0.21f, 0.23f), FLinearColor(0.08f, 0.08f, 0.09f) },
			{ TEXT("Forest"),         FLinearColor(0.16f, 0.32f, 0.12f), FLinearColor(0.30f, 0.22f, 0.10f) },
			{ TEXT("Desert"),         FLinearColor(0.70f, 0.55f, 0.32f), FLinearColor(0.42f, 0.30f, 0.16f) },
			{ TEXT("Arctic"),         FLinearColor(0.90f, 0.92f, 0.95f), FLinearColor(0.45f, 0.55f, 0.65f) },
			{ TEXT("Crimson"),        FLinearColor(0.75f, 0.05f, 0.06f), FLinearColor(0.10f, 0.02f, 0.02f) },
			{ TEXT("Ocean"),          FLinearColor(0.05f, 0.35f, 0.80f), FLinearColor(0.02f, 0.10f, 0.25f) },
			{ TEXT("Royal"),          FLinearColor(0.40f, 0.12f, 0.85f), FLinearColor(0.95f, 0.75f, 0.15f) },
			{ TEXT("Gold"),           FLinearColor(1.00f, 0.70f, 0.12f), FLinearColor(0.55f, 0.35f, 0.05f) },
			{ TEXT("Bubblegum"),      FLinearColor(1.00f, 0.45f, 0.75f), FLinearColor(0.35f, 0.85f, 1.00f) },
			{ TEXT("Lava"),           FLinearColor(1.00f, 0.30f, 0.02f), FLinearColor(0.05f, 0.03f, 0.03f) },
			{ TEXT("Toxic"),          FLinearColor(0.50f, 1.00f, 0.10f), FLinearColor(0.30f, 0.05f, 0.45f) },
			{ TEXT("Galaxy"),         FLinearColor(0.10f, 0.05f, 0.40f), FLinearColor(1.00f, 0.35f, 0.85f) },
		};
	}

	FZSWeaponBuild MakeBuild(const TCHAR* Weapon, std::initializer_list<const TCHAR*> Attachments, uint8 Camo)
	{
		FZSWeaponBuild Build;
		Build.WeaponId = FName(Weapon);
		Build.Attachments.SetNum(ZS_NUM_SLOTS);
		Build.Camo = Camo;
		for (const TCHAR* Id : Attachments)
		{
			if (const FZSAttachmentDef* Def = ZSWeaponDB::FindAttachment(FName(Id)))
			{
				Build.SetAttachment(Def->Slot, Def->Id);
			}
		}
		return Build;
	}
}

const TCHAR* FZSDisplayStats::Label(int32 Index)
{
	static const TCHAR* Labels[] = { TEXT("Damage"), TEXT("Fire Rate"), TEXT("Range"), TEXT("Accuracy"), TEXT("Mobility"), TEXT("Handling") };
	return Labels[FMath::Clamp(Index, 0, 5)];
}

namespace ZSWeaponDB
{
	const TArray<FZSWeaponDef>& Weapons()
	{
		static const TArray<FZSWeaponDef> Data = BuildWeapons();
		return Data;
	}

	const FZSWeaponDef* FindWeapon(FName Id)
	{
		for (const FZSWeaponDef& Def : Weapons())
		{
			if (Def.Id == Id)
			{
				return &Def;
			}
		}
		return nullptr;
	}

	const TArray<FZSAttachmentDef>& Attachments()
	{
		static const TArray<FZSAttachmentDef> Data = BuildAttachments();
		return Data;
	}

	const FZSAttachmentDef* FindAttachment(FName Id)
	{
		if (Id.IsNone())
		{
			return nullptr;
		}
		for (const FZSAttachmentDef& Def : Attachments())
		{
			if (Def.Id == Id)
			{
				return &Def;
			}
		}
		return nullptr;
	}

	bool IsCompatible(const FZSWeaponDef& Weapon, const FZSAttachmentDef& Attachment)
	{
		return (Attachment.ClassMask & Bit(Weapon.Class)) != 0;
	}

	TArray<const FZSAttachmentDef*> CompatibleAttachments(const FZSWeaponDef& Weapon, EZSSlot Slot)
	{
		TArray<const FZSAttachmentDef*> Out;
		for (const FZSAttachmentDef& Def : Attachments())
		{
			if (Def.Slot == Slot && IsCompatible(Weapon, Def))
			{
				Out.Add(&Def);
			}
		}
		return Out;
	}

	TArray<const FZSWeaponDef*> WeaponsFor(bool bSecondary)
	{
		TArray<const FZSWeaponDef*> Out;
		for (const FZSWeaponDef& Def : Weapons())
		{
			if (Def.bSecondary == bSecondary)
			{
				Out.Add(&Def);
			}
		}
		return Out;
	}

	const TArray<FZSCamo>& Camos()
	{
		static const TArray<FZSCamo> Data = BuildCamos();
		return Data;
	}

	const FZSCamo& Camo(int32 Index)
	{
		const TArray<FZSCamo>& All = Camos();
		return All[FMath::Clamp(Index, 0, All.Num() - 1)];
	}

	FZSWeaponStats ResolveStats(const FZSWeaponBuild& Build)
	{
		const FZSWeaponDef* Def = FindWeapon(Build.WeaponId);
		if (!Def)
		{
			Def = &Weapons()[0];
		}
		FZSWeaponStats S = Def->Stats;
		S.SightZ = Def->Model.IronSightZ;
		S.EyeRelief = Def->bSecondary ? 26.f : 22.f;

		float MuzzleExtend = 0.f;
		float BarrelExtend = 0.f;
		float MagMult = 1.f;
		for (int32 SlotIndex = 0; SlotIndex < ZS_NUM_SLOTS; ++SlotIndex)
		{
			const FZSAttachmentDef* A = FindAttachment(Build.GetAttachment(static_cast<EZSSlot>(SlotIndex)));
			if (!A || !IsCompatible(*Def, *A))
			{
				continue;
			}
			const FZSStatMods& M = A->Mods;
			S.Damage *= M.Damage;
			S.MinDamage *= M.Damage;
			S.RangeStart *= M.Range;
			S.RangeEnd *= M.Range;
			S.RPM *= M.FireRate;
			MagMult *= M.Mag;
			S.ReloadTime *= M.Reload;
			S.AdsTime *= M.Ads;
			S.HipSpread *= M.HipSpread;
			S.AdsSpread *= M.AdsSpread;
			S.RecoilV *= M.RecoilV;
			S.RecoilH *= M.RecoilH;
			S.MoveSpeed *= M.Move;
			S.SprintToFire *= M.SprintToFire;
			S.bSuppressed |= M.bSuppress;

			if (A->Slot == EZSSlot::Optic)
			{
				S.SightZ = Def->Model.Sockets[(int32)EZSSlot::Optic].Z + A->SightZ;
				S.Zoom = A->Zoom;
				S.EyeRelief = A->EyeRelief;
				S.bScope = A->bScope;
			}
			else if (A->Slot == EZSSlot::Barrel)
			{
				BarrelExtend += A->Extend;
			}
			else if (A->Slot == EZSSlot::Muzzle)
			{
				MuzzleExtend += A->Extend;
			}
		}
		S.MagSize = FMath::Max(1, FMath::RoundToInt(S.MagSize * MagMult));
		S.MuzzlePos = Def->Model.Sockets[(int32)EZSSlot::Muzzle] + FVector(BarrelExtend + MuzzleExtend, 0.f, 0.f);
		return S;
	}

	FZSWeaponBuild Sanitize(const FZSWeaponBuild& Build, bool bSecondary)
	{
		FZSWeaponBuild Out;
		const FZSWeaponDef* Def = FindWeapon(Build.WeaponId);
		if (!Def || Def->bSecondary != bSecondary)
		{
			const FZSLoadout Fallback = DefaultLoadout(0);
			return bSecondary ? Fallback.Secondary : Fallback.Primary;
		}
		Out.WeaponId = Def->Id;
		Out.Camo = static_cast<uint8>(FMath::Clamp<int32>(Build.Camo, 0, Camos().Num() - 1));
		Out.Attachments.SetNum(ZS_NUM_SLOTS);
		int32 Count = 0;
		for (int32 SlotIndex = 0; SlotIndex < ZS_NUM_SLOTS && Count < ZS_MAX_ATTACHMENTS; ++SlotIndex)
		{
			const EZSSlot Slot = static_cast<EZSSlot>(SlotIndex);
			const FZSAttachmentDef* A = FindAttachment(Build.GetAttachment(Slot));
			if (A && A->Slot == Slot && IsCompatible(*Def, *A))
			{
				Out.Attachments[SlotIndex] = A->Id;
				++Count;
			}
		}
		return Out;
	}

	FZSDisplayStats DisplayStats(const FZSWeaponStats& S)
	{
		FZSDisplayStats D;
		const float ShotDamage = S.Damage * S.Pellets;
		D.Values[0] = FMath::Clamp(ShotDamage / 120.f, 0.05f, 1.f);
		D.Values[1] = FMath::Clamp(S.RPM / 1050.f, 0.05f, 1.f);
		D.Values[2] = FMath::Clamp(S.RangeEnd / 9000.f, 0.05f, 1.f);
		D.Values[3] = FMath::Clamp(1.f - (S.RecoilV * 0.55f + S.RecoilH * 0.8f) / 2.2f, 0.05f, 1.f);
		D.Values[4] = FMath::Clamp((S.MoveSpeed - 0.8f) / 0.3f, 0.05f, 1.f);
		D.Values[5] = FMath::Clamp(1.f - (S.AdsTime - 0.12f) / 0.45f - (S.SprintToFire - 0.1f) * 0.6f, 0.05f, 1.f);
		return D;
	}

	FZSLoadout DefaultLoadout(int32 Index)
	{
		FZSLoadout L;
		switch (Index % ZS_NUM_CLASSES)
		{
		case 0:
			L.Name = TEXT("Assault");
			L.Primary = MakeBuild(TEXT("vx7"), { TEXT("reddot"), TEXT("vgrip"), TEXT("extmag"), TEXT("compensator") }, 0);
			L.Secondary = MakeBuild(TEXT("viper"), {}, 0);
			break;
		case 1:
			L.Name = TEXT("Run & Gun");
			L.Primary = MakeBuild(TEXT("hornet"), { TEXT("laser"), TEXT("lightstock"), TEXT("fastmag"), TEXT("shortbarrel") }, 8);
			L.Secondary = MakeBuild(TEXT("stinger"), {}, 8);
			break;
		default:
			L.Name = TEXT("Overwatch");
			L.Primary = MakeBuild(TEXT("longshot"), { TEXT("scope8x"), TEXT("heavystock") }, 1);
			L.Secondary = MakeBuild(TEXT("thunderclap"), {}, 1);
			break;
		}
		return L;
	}

	const TArray<FName>& GunGameLadder()
	{
		static const TArray<FName> Ladder = {
			TEXT("mako"), TEXT("vx7"), TEXT("grizzly"), TEXT("trident"), TEXT("wasp"), TEXT("hornet"),
			TEXT("lynx"), TEXT("buzzsaw"), TEXT("sawtooth"), TEXT("thumper"), TEXT("doublecross"), TEXT("arbiter"),
			TEXT("frontier"), TEXT("vulture"), TEXT("popper"), TEXT("sledge"), TEXT("ace"), TEXT("thunderclap") };
		return Ladder;
	}

	FZSWeaponBuild GunGameBuild(int32 Level)
	{
		const TArray<FName>& Ladder = GunGameLadder();
		const FName Id = Ladder[FMath::Clamp(Level, 0, Ladder.Num() - 1)];
		FZSWeaponBuild Build;
		Build.WeaponId = Id;
		Build.Attachments.SetNum(ZS_NUM_SLOTS);
		Build.Camo = static_cast<uint8>(Level % Camos().Num());
		if (const FZSWeaponDef* Def = FindWeapon(Id))
		{
			for (const FName& AttachmentId : Def->DefaultAttachments)
			{
				if (const FZSAttachmentDef* A = FindAttachment(AttachmentId))
				{
					Build.SetAttachment(A->Slot, A->Id);
				}
			}
		}
		return Build;
	}

	FZSLoadout RandomLoadout(FRandomStream& Rng)
	{
		FZSLoadout L;
		L.Name = TEXT("Bot");
		for (int32 Pass = 0; Pass < 2; ++Pass)
		{
			const bool bSecondary = Pass == 1;
			TArray<const FZSWeaponDef*> Options = WeaponsFor(bSecondary);
			// Bots skip the bolt-action sniper most of the time; it plays badly with simple AI.
			const FZSWeaponDef* Weapon = Options[Rng.RandRange(0, Options.Num() - 1)];
			if (Weapon->Class == EZSWeaponClass::Sniper && Rng.FRand() < 0.75f)
			{
				Weapon = FindWeapon(TEXT("vx7"));
			}
			FZSWeaponBuild Build;
			Build.WeaponId = Weapon->Id;
			Build.Attachments.SetNum(ZS_NUM_SLOTS);
			Build.Camo = static_cast<uint8>(Rng.RandRange(0, Camos().Num() - 1));
			int32 Count = 0;
			for (int32 SlotIndex = 0; SlotIndex < ZS_NUM_SLOTS; ++SlotIndex)
			{
				TArray<const FZSAttachmentDef*> Choices = CompatibleAttachments(*Weapon, static_cast<EZSSlot>(SlotIndex));
				if (Choices.Num() > 0 && Count < (bSecondary ? 2 : 4) && Rng.FRand() < 0.6f)
				{
					Build.Attachments[SlotIndex] = Choices[Rng.RandRange(0, Choices.Num() - 1)]->Id;
					++Count;
				}
			}
			if (Weapon->Class == EZSWeaponClass::Sniper)
			{
				Build.SetAttachment(EZSSlot::Optic, TEXT("scope8x"));
			}
			(bSecondary ? L.Secondary : L.Primary) = Sanitize(Build, bSecondary);
		}
		for (int32 Tier = 0; Tier < ZS_NUM_PERK_TIERS; ++Tier)
		{
			L.SetPerkChoice(Tier, static_cast<uint8>(Rng.RandRange(0, ZS_PERKS_PER_TIER - 1)));
		}
		return L;
	}

	FString ClassName(EZSWeaponClass Class)
	{
		switch (Class)
		{
		case EZSWeaponClass::AssaultRifle: return TEXT("Assault Rifle");
		case EZSWeaponClass::SMG:          return TEXT("SMG");
		case EZSWeaponClass::LMG:          return TEXT("LMG");
		case EZSWeaponClass::Marksman:     return TEXT("Marksman Rifle");
		case EZSWeaponClass::Sniper:       return TEXT("Sniper Rifle");
		case EZSWeaponClass::Shotgun:      return TEXT("Shotgun");
		case EZSWeaponClass::Pistol:       return TEXT("Handgun");
		case EZSWeaponClass::Launcher:     return TEXT("Launcher");
		}
		return FString();
	}

	FString SlotName(EZSSlot Slot)
	{
		switch (Slot)
		{
		case EZSSlot::Muzzle:      return TEXT("Muzzle");
		case EZSSlot::Barrel:      return TEXT("Barrel");
		case EZSSlot::Optic:       return TEXT("Optic");
		case EZSSlot::Underbarrel: return TEXT("Underbarrel");
		case EZSSlot::Magazine:    return TEXT("Magazine");
		case EZSSlot::Stock:       return TEXT("Stock");
		}
		return FString();
	}

	FString DescribeMods(const FZSAttachmentDef& A)
	{
		TArray<FString> Pros;
		TArray<FString> Cons;
		auto Rate = [&](float Value, bool bHigherIsBetter, const TCHAR* Label)
		{
			if (FMath::IsNearlyEqual(Value, 1.f, 0.005f))
			{
				return;
			}
			const bool bGood = bHigherIsBetter ? Value > 1.f : Value < 1.f;
			(bGood ? Pros : Cons).Add(Label);
		};
		const FZSStatMods& M = A.Mods;
		Rate(M.Damage, true, TEXT("Damage"));
		Rate(M.Range, true, TEXT("Range"));
		Rate(M.FireRate, true, TEXT("Fire Rate"));
		Rate(M.Mag, true, TEXT("Mag Capacity"));
		Rate(M.Reload, false, TEXT("Reload Speed"));
		Rate(M.Ads, false, TEXT("ADS Speed"));
		Rate(M.HipSpread, false, TEXT("Hip Fire Accuracy"));
		Rate(M.AdsSpread, false, TEXT("Aim Accuracy"));
		Rate(M.RecoilV, false, TEXT("Vertical Recoil Control"));
		Rate(M.RecoilH, false, TEXT("Horizontal Recoil Control"));
		Rate(M.Move, true, TEXT("Movement Speed"));
		Rate(M.SprintToFire, false, TEXT("Sprint to Fire"));
		if (M.bSuppress)
		{
			Pros.Add(TEXT("Hidden from radar"));
		}
		if (A.Zoom > 0.f)
		{
			Pros.Add(FString::Printf(TEXT("%.1fx zoom"), A.Zoom));
		}
		FString Out;
		for (const FString& P : Pros)
		{
			Out += TEXT("+") + P + TEXT("   ");
		}
		for (const FString& C : Cons)
		{
			Out += TEXT("-") + C + TEXT("   ");
		}
		return Out.TrimEnd();
	}
}
