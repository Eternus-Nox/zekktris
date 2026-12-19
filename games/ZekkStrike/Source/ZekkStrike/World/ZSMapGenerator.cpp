#include "World/ZSMapGenerator.h"
#include "ZekkStrike.h"
#include "Core/ZSArt.h"
#include "ProceduralMeshComponent.h"
#include "Components/BoxComponent.h"
#include "Components/DirectionalLightComponent.h"
#include "Components/SkyLightComponent.h"
#include "Components/SkyAtmosphereComponent.h"
#include "Components/ExponentialHeightFogComponent.h"
#include "Components/PostProcessComponent.h"
#include "Engine/Texture2D.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "Net/UnrealNetwork.h"

namespace
{
	constexpr float RoadHalf = 420.f;
	constexpr float RoadBlend = 1200.f;
	constexpr float PoiBlend = 1800.f;
	constexpr float FloorHeight = 340.f;
	constexpr float WallThickness = 20.f;

	FVector LocalToWorld(const FVector& Origin, float Yaw, float LX, float LY, float LZ)
	{
		const FVector2D R = FVector2D(LX, LY).GetRotated(Yaw);
		return FVector(Origin.X + R.X, Origin.Y + R.Y, Origin.Z + LZ);
	}

	FVector2D Dir2D(float YawDegrees)
	{
		const float Rad = FMath::DegreesToRadians(YawDegrees);
		return FVector2D(FMath::Cos(Rad), FMath::Sin(Rad));
	}

	float SegmentDistance(const FVector2D& P, const FVector2D& A, const FVector2D& B, float& OutT)
	{
		const FVector2D AB = B - A;
		const double LenSq = AB.SizeSquared();
		OutT = LenSq > 1.0 ? FMath::Clamp(static_cast<float>(FVector2D::DotProduct(P - A, AB) / LenSq), 0.f, 1.f) : 0.f;
		return static_cast<float>(FVector2D::Distance(P, A + AB * OutT));
	}

	FColor Shade(const FColor& C, float Factor)
	{
		return FColor(
			static_cast<uint8>(FMath::Clamp(C.R * Factor, 0.f, 255.f)),
			static_cast<uint8>(FMath::Clamp(C.G * Factor, 0.f, 255.f)),
			static_cast<uint8>(FMath::Clamp(C.B * Factor, 0.f, 255.f)));
	}

	// Bright, toy-like palette.
	const FColor ColRoad(78, 80, 88);
	const FColor ColRoadLine(235, 225, 160);
	const FColor ColConcrete(168, 168, 172);
	const FColor ColBaseGround(132, 136, 118);
	const FColor ColSiteGround(176, 150, 112);
	const FColor ColFieldA(196, 166, 82);
	const FColor ColFieldB(156, 124, 62);
	const FColor ColWood(178, 122, 68);
	const FColor ColWoodDark(120, 80, 46);
	const FColor ColTrunk(112, 76, 46);
	const FColor ColRock(138, 136, 142);
	const FColor ColRockDark(108, 106, 116);
	const FColor ColMetal(96, 102, 112);
	const FColor ColCloud(250, 251, 255);
	const FColor ColBarrier(186, 184, 176);
	const FColor ColSandbag(170, 150, 104);
	const FColor ColHay(232, 196, 92);
	const FColor ColWindow(120, 190, 235);

	const FColor WallColors[] = {
		FColor(244, 222, 170), FColor(186, 222, 240), FColor(240, 180, 170), FColor(200, 230, 180),
		FColor(250, 240, 225), FColor(230, 200, 240), FColor(250, 214, 140), FColor(170, 200, 210) };
	const FColor RoofColors[] = {
		FColor(214, 70, 58), FColor(60, 110, 200), FColor(70, 150, 90), FColor(120, 72, 160),
		FColor(230, 140, 40), FColor(80, 80, 96) };
	const FColor ContainerColors[] = {
		FColor(206, 58, 46), FColor(46, 110, 200), FColor(50, 160, 90), FColor(236, 150, 32),
		FColor(240, 200, 40), FColor(150, 70, 160), FColor(60, 170, 180) };
	const FColor CarColors[] = {
		FColor(230, 60, 60), FColor(60, 140, 230), FColor(250, 210, 60), FColor(240, 240, 240), FColor(80, 200, 120) };

	struct FBiomePalette
	{
		FColor GroundA;
		FColor GroundB;
		FColor Cliff;
		FColor Leaves[3];
	};

	const FBiomePalette& Palette(EZSBiome Biome)
	{
		static const FBiomePalette Meadow = { FColor(98, 186, 72), FColor(82, 168, 60), FColor(142, 136, 128),
			{ FColor(62, 156, 52), FColor(86, 178, 64), FColor(48, 134, 48) } };
		static const FBiomePalette Autumn = { FColor(178, 170, 76), FColor(196, 150, 66), FColor(150, 118, 98),
			{ FColor(236, 124, 40), FColor(218, 72, 42), FColor(246, 182, 58) } };
		static const FBiomePalette Desert = { FColor(234, 206, 144), FColor(222, 190, 128), FColor(204, 142, 96),
			{ FColor(92, 156, 74), FColor(110, 170, 80), FColor(80, 140, 66) } };
		static const FBiomePalette Snow = { FColor(236, 241, 250), FColor(220, 229, 243), FColor(126, 132, 148),
			{ FColor(34, 96, 66), FColor(44, 110, 74), FColor(28, 84, 60) } };
		switch (Biome)
		{
		case EZSBiome::Autumn: return Autumn;
		case EZSBiome::Desert: return Desert;
		case EZSBiome::Snow: return Snow;
		default: return Meadow;
		}
	}

	const TCHAR* NameAdjectives[] = {
		TEXT("Breezy"), TEXT("Rusty"), TEXT("Sleepy"), TEXT("Lucky"), TEXT("Windy"), TEXT("Crooked"), TEXT("Muddy"),
		TEXT("Shady"), TEXT("Frosty"), TEXT("Dusty"), TEXT("Sunny"), TEXT("Rocky"), TEXT("Quiet"), TEXT("Golden"), TEXT("Broken") };
	const TCHAR* NameNouns[] = {
		TEXT("Hollow"), TEXT("Acres"), TEXT("Crossing"), TEXT("Yard"), TEXT("Heights"), TEXT("Point"), TEXT("Junction"),
		TEXT("Springs"), TEXT("Ridge"), TEXT("Flats"), TEXT("Grove"), TEXT("Docks"), TEXT("Mill"), TEXT("Outlook"), TEXT("Gulch") };
	const TCHAR* MapNames[] = {
		TEXT("Valley"), TEXT("Highlands"), TEXT("Basin"), TEXT("Frontier"), TEXT("Islands"), TEXT("Canyon"), TEXT("Meadows"), TEXT("Wilds") };
}

AZSMapGenerator::AZSMapGenerator()
{
	PrimaryActorTick.bCanEverTick = false;
	bReplicates = true;
	bAlwaysRelevant = true;
	SetNetUpdateFrequency(1.f);
	RootComponent = CreateDefaultSubobject<USceneComponent>(TEXT("Root"));
	RootComponent->SetMobility(EComponentMobility::Static);
}

void AZSMapGenerator::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const
{
	Super::GetLifetimeReplicatedProps(OutLifetimeProps);
	DOREPLIFETIME(AZSMapGenerator, Params);
}

AZSMapGenerator* AZSMapGenerator::Find(const UObject* WorldContext)
{
	const UWorld* World = WorldContext ? WorldContext->GetWorld() : nullptr;
	if (!World)
	{
		return nullptr;
	}
	for (TActorIterator<AZSMapGenerator> It(const_cast<UWorld*>(World)); It; ++It)
	{
		return *It;
	}
	return nullptr;
}

void AZSMapGenerator::ServerGenerate(const FZSMapParams& InParams)
{
	Params = InParams;
	if (Params.Seed == 0)
	{
		Params.Seed = 1;
	}
	Generate();
	ForceNetUpdate();
}

void AZSMapGenerator::OnRep_Params()
{
	Generate();
}

void AZSMapGenerator::Generate()
{
	if (bGenerated || Params.Seed == 0)
	{
		return;
	}
	bGenerated = true;
	const double StartTime = FPlatformTime::Seconds();

	Plan();
	BuildTerrain();
	BuildPois();
	BuildScatter();
	BuildSpawns();
	BuildBoundary();
	if (GetNetMode() != NM_DedicatedServer)
	{
		BuildSky();
	}
	FlushChunks();

	UE_LOG(LogZekk, Log, TEXT("Generated map '%s' (seed %d, %s, %d POIs, %d spawns) in %.2fs"),
		*MapName, Params.Seed, *ZS::MapSizeName(Params.Size), Pois.Num(), Spawns.Num(), FPlatformTime::Seconds() - StartTime);
}

// =====================================================================================
// Planning: everything here is pure data, so the height function can use it.
// =====================================================================================

void AZSMapGenerator::Plan()
{
	FRandomStream Rng(Params.Seed);
	HalfExtent = ZS::MapSizeUU(Params.Size) * 0.5f;
	WorldHalf = HalfExtent + 7000.f;
	CellSize = Params.Size == EZSMapSize::Huge ? 560.f : 500.f;
	ChunkSize = 8000.f;
	ChunksPerSide = FMath::CeilToInt(2.f * WorldHalf / ChunkSize);

	TerrainAmp = Rng.FRandRange(550.f, 1300.f);
	TerrainScale = Rng.FRandRange(7500.f, 12500.f);
	NoiseOffset = FVector2D(Rng.FRandRange(-4000.f, 4000.f), Rng.FRandRange(-4000.f, 4000.f));
	PrimaryBiome = static_cast<EZSBiome>(Rng.RandRange(0, 3));
	SecondaryBiome = static_cast<EZSBiome>((static_cast<int32>(PrimaryBiome) + Rng.RandRange(1, 3)) % 4);
	SnowLine = PrimaryBiome == EZSBiome::Desert ? 1e9f : TerrainAmp * 1.5f;
	SunYaw = Rng.FRandRange(0.f, 360.f);
	MapName = FString::Printf(TEXT("%s %s"), NameAdjectives[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(NameAdjectives)) - 1)], MapNames[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(MapNames)) - 1)]);

	const float AxisYaw = Rng.FRandRange(0.f, 360.f);
	BaseAxis = Dir2D(AxisYaw);
	const FVector2D Perp(-BaseAxis.Y, BaseAxis.X);

	Pois.Reset();
	Roads.Reset();

	const bool bBases = Params.Mode == EZSMode::TDM || Params.Mode == EZSMode::KillConfirmed || Params.Mode == EZSMode::CTF || Params.Mode == EZSMode::SND;
	if (bBases)
	{
		const float D = HalfExtent * 0.72f;
		for (int32 End = 0; End < 2; ++End)
		{
			FZSPoi Base;
			Base.Type = EZSPoiType::Base;
			Base.Center = BaseAxis * (End == 0 ? -D : D);
			Base.Radius = 2200.f;
			Base.Yaw = End == 0 ? AxisYaw : AxisYaw + 180.f;
			Base.Tag = End;
			Base.Name = End == 0 ? TEXT("West Base") : TEXT("East Base");
			Pois.Add(Base);
		}
	}
	if (Params.Mode == EZSMode::SND)
	{
		const float D = HalfExtent * 0.72f;
		for (int32 Site = 0; Site < 2; ++Site)
		{
			FZSPoi Poi;
			Poi.Type = EZSPoiType::Site;
			Poi.Center = BaseAxis * (D * 0.35f) + Perp * (HalfExtent * 0.32f * (Site == 0 ? 1.f : -1.f));
			Poi.Radius = 1500.f;
			Poi.Yaw = AxisYaw;
			Poi.Tag = Site;
			Poi.Name = Site == 0 ? TEXT("Site A") : TEXT("Site B");
			Pois.Add(Poi);
		}
	}

	const int32 Wanted = Params.Size == EZSMapSize::Medium ? 6 : (Params.Size == EZSMapSize::Large ? 9 : 14);
	int32 Placed = 0;
	for (int32 Try = 0; Try < 600 && Placed < Wanted; ++Try)
	{
		const int32 Roll = Rng.RandRange(0, 10);
		EZSPoiType Type = EZSPoiType::Town;
		float Radius = 3200.f;
		if (Roll <= 2) { Type = EZSPoiType::Town; Radius = 3200.f; }
		else if (Roll <= 4) { Type = EZSPoiType::Outpost; Radius = 2000.f; }
		else if (Roll <= 6) { Type = EZSPoiType::Farm; Radius = 2600.f; }
		else if (Roll <= 8) { Type = EZSPoiType::Yard; Radius = 2300.f; }
		else { Type = EZSPoiType::Ruins; Radius = 2000.f; }
		Radius *= Rng.FRandRange(0.9f, 1.15f);

		const float Range = HalfExtent * 0.86f - Radius;
		const FVector2D Center(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		bool bOk = true;
		for (const FZSPoi& Other : Pois)
		{
			if (FVector2D::Distance(Center, Other.Center) < Radius + Other.Radius + 1500.f)
			{
				bOk = false;
				break;
			}
		}
		if (!bOk)
		{
			continue;
		}
		FZSPoi Poi;
		Poi.Type = Type;
		Poi.Center = Center;
		Poi.Radius = Radius;
		Poi.Yaw = Rng.FRandRange(0.f, 360.f);
		Poi.Name = FString::Printf(TEXT("%s %s"), NameAdjectives[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(NameAdjectives)) - 1)], NameNouns[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(NameNouns)) - 1)]);
		Pois.Add(Poi);
		++Placed;
	}

	for (FZSPoi& Poi : Pois)
	{
		Poi.Height = RawHeight(Poi.Center.X, Poi.Center.Y) + BorderHeight(Poi.Center.X, Poi.Center.Y);
	}

	// Roads: minimum spanning tree between all POIs, plus a street through every town.
	if (Pois.Num() > 1)
	{
		TArray<bool> InTree;
		InTree.Init(false, Pois.Num());
		InTree[0] = true;
		for (int32 Added = 1; Added < Pois.Num(); ++Added)
		{
			float Best = TNumericLimits<float>::Max();
			int32 BestA = -1, BestB = -1;
			for (int32 A = 0; A < Pois.Num(); ++A)
			{
				if (!InTree[A]) continue;
				for (int32 B = 0; B < Pois.Num(); ++B)
				{
					if (InTree[B]) continue;
					const float Dist = FVector2D::Distance(Pois[A].Center, Pois[B].Center);
					if (Dist < Best)
					{
						Best = Dist;
						BestA = A;
						BestB = B;
					}
				}
			}
			if (BestB < 0)
			{
				break;
			}
			InTree[BestB] = true;
			FZSRoad Road;
			Road.A = Pois[BestA].Center;
			Road.B = Pois[BestB].Center;
			Road.HeightA = Pois[BestA].Height;
			Road.HeightB = Pois[BestB].Height;
			Roads.Add(Road);
		}
	}
	for (const FZSPoi& Poi : Pois)
	{
		if (Poi.Type == EZSPoiType::Town)
		{
			const FVector2D Dir = Dir2D(Poi.Yaw);
			FZSRoad Street;
			Street.A = Poi.Center - Dir * Poi.Radius;
			Street.B = Poi.Center + Dir * Poi.Radius;
			Street.HeightA = Street.HeightB = Poi.Height;
			Roads.Add(Street);
		}
	}
}

// =====================================================================================
// Height & colour
// =====================================================================================

float AZSMapGenerator::RawHeight(float X, float Y) const
{
	float H = 0.f;
	float Amp = TerrainAmp;
	float Freq = 1.f / TerrainScale;
	for (int32 Octave = 0; Octave < 4; ++Octave)
	{
		H += FMath::PerlinNoise2D(FVector2D(X * Freq + NoiseOffset.X + Octave * 37.1f, Y * Freq + NoiseOffset.Y + Octave * 11.3f)) * Amp;
		Amp *= 0.42f;
		Freq *= 2.05f;
	}
	const float Broad = 1.f / (TerrainScale * 3.5f);
	H += FMath::PerlinNoise2D(FVector2D(X * Broad + NoiseOffset.Y, Y * Broad - NoiseOffset.X)) * TerrainAmp * 1.2f;
	return H;
}

float AZSMapGenerator::BorderHeight(float X, float Y) const
{
	const float Start = HalfExtent * 0.93f;
	const float Edge = FMath::Max(FMath::Abs(X), FMath::Abs(Y)) - Start;
	if (Edge <= 0.f)
	{
		return 0.f;
	}
	const float T = Edge / FMath::Max(1.f, WorldHalf - Start);
	const float Ridges = FMath::PerlinNoise2D(FVector2D(X / 3000.f + 91.f, Y / 3000.f - 17.f));
	return ZS::Smooth(T * 1.4f) * 6000.f + Ridges * 900.f * T;
}

float AZSMapGenerator::RoadDistance(const FVector2D& P, float* OutRoadHeight) const
{
	float Best = TNumericLimits<float>::Max();
	float BestHeight = 0.f;
	for (const FZSRoad& Road : Roads)
	{
		float T = 0.f;
		const float Dist = SegmentDistance(P, Road.A, Road.B, T);
		if (Dist < Best)
		{
			Best = Dist;
			BestHeight = FMath::Lerp(Road.HeightA, Road.HeightB, ZS::Smooth(T));
		}
	}
	if (OutRoadHeight)
	{
		*OutRoadHeight = BestHeight;
	}
	return Best;
}

float AZSMapGenerator::GetGroundHeight(float X, float Y) const
{
	const FVector2D P(X, Y);
	float H = RawHeight(X, Y);

	float RoadH = 0.f;
	const float RoadDist = RoadDistance(P, &RoadH);
	if (RoadDist < RoadHalf + RoadBlend)
	{
		const float W = 1.f - ZS::Smooth((RoadDist - RoadHalf) / RoadBlend);
		H = FMath::Lerp(H, RoadH, W * 0.92f);
	}
	for (const FZSPoi& Poi : Pois)
	{
		const float Dist = FVector2D::Distance(P, Poi.Center);
		if (Dist < Poi.Radius + PoiBlend)
		{
			const float W = 1.f - ZS::Smooth((Dist - Poi.Radius) / PoiBlend);
			H = FMath::Lerp(H, Poi.Height, W);
		}
	}
	return H + BorderHeight(X, Y);
}

EZSBiome AZSMapGenerator::BiomeAt(float X, float Y) const
{
	const float N = FMath::PerlinNoise2D(FVector2D(X / 30000.f + NoiseOffset.X * 0.37f, Y / 30000.f - NoiseOffset.Y * 0.21f));
	return N > 0.12f ? SecondaryBiome : PrimaryBiome;
}

const FZSPoi* AZSMapGenerator::PoiAt(const FVector2D& P, float Scale) const
{
	for (const FZSPoi& Poi : Pois)
	{
		if (FVector2D::Distance(P, Poi.Center) < Poi.Radius * Scale)
		{
			return &Poi;
		}
	}
	return nullptr;
}

FColor AZSMapGenerator::TerrainColor(const FVector& Centroid, const FVector& Normal) const
{
	const FVector2D P(Centroid.X, Centroid.Y);
	const EZSBiome Biome = BiomeAt(Centroid.X, Centroid.Y);
	const FBiomePalette& Pal = Palette(Biome);
	const bool bOutside = FMath::Max(FMath::Abs(Centroid.X), FMath::Abs(Centroid.Y)) > HalfExtent;

	if (!bOutside)
	{
		if (RoadDistance(P) < RoadHalf)
		{
			return ColRoad;
		}
		if (const FZSPoi* Poi = PoiAt(P, 0.85f))
		{
			switch (Poi->Type)
			{
			case EZSPoiType::Yard:
			case EZSPoiType::Outpost:
				return ColConcrete;
			case EZSPoiType::Base:
				return ColBaseGround;
			case EZSPoiType::Site:
				return ColSiteGround;
			case EZSPoiType::Farm:
			{
				const FVector2D Local = (P - Poi->Center).GetRotated(-Poi->Yaw);
				if (Local.X > 0.f)
				{
					return (FMath::FloorToInt(Local.Y / 300.f) & 1) ? ColFieldA : ColFieldB;
				}
				break;
			}
			default:
				break;
			}
		}
	}

	if (Normal.Z < 0.78f)
	{
		return Normal.Z < 0.6f ? Shade(Pal.Cliff, 0.9f) : Pal.Cliff;
	}
	const float Variation = FMath::PerlinNoise2D(FVector2D(Centroid.X / 1800.f + 3.3f, Centroid.Y / 1800.f - 7.1f));
	if (Biome == EZSBiome::Snow || Centroid.Z > SnowLine)
	{
		const FBiomePalette& SnowPal = Palette(EZSBiome::Snow);
		return Variation > 0.f ? SnowPal.GroundA : SnowPal.GroundB;
	}
	return Variation > 0.f ? Pal.GroundA : Pal.GroundB;
}

// =====================================================================================
// Chunked mesh builders
// =====================================================================================

int32 AZSMapGenerator::ChunkKey(const FVector& At) const
{
	const int32 CX = FMath::Clamp(FMath::FloorToInt((At.X + WorldHalf) / ChunkSize), 0, ChunksPerSide - 1);
	const int32 CY = FMath::Clamp(FMath::FloorToInt((At.Y + WorldHalf) / ChunkSize), 0, ChunksPerSide - 1);
	return CY * ChunksPerSide + CX;
}

FZSMeshBuilder& AZSMapGenerator::Solid(const FVector& At)
{
	return SolidChunks.FindOrAdd(ChunkKey(At));
}

FZSMeshBuilder& AZSMapGenerator::Decor(const FVector& At)
{
	return DecorChunks.FindOrAdd(ChunkKey(At));
}

void AZSMapGenerator::AddFootprint(const FVector2D& Center, const FVector2D& Extent, float Yaw, float Height)
{
	FZSFootprint Footprint;
	Footprint.Center = Center;
	Footprint.Extent = Extent;
	Footprint.Yaw = Yaw;
	Footprint.Height = Height;
	Footprints.Add(Footprint);
}

bool AZSMapGenerator::IsBlocked2D(const FVector2D& Point, float Margin) const
{
	for (const FZSFootprint& F : Footprints)
	{
		const float Reach = static_cast<float>(F.Extent.Size()) + Margin;
		if (FVector2D::DistSquared(Point, F.Center) > Reach * Reach)
		{
			continue;
		}
		const FVector2D Local = (Point - F.Center).GetRotated(-F.Yaw);
		if (FMath::Abs(Local.X) < F.Extent.X + Margin && FMath::Abs(Local.Y) < F.Extent.Y + Margin)
		{
			return true;
		}
	}
	return false;
}

FVector AZSMapGenerator::RandomOpenPoint(FRandomStream& Rng, float EdgeMargin) const
{
	const float Range = HalfExtent - EdgeMargin;
	for (int32 Try = 0; Try < 40; ++Try)
	{
		const FVector2D P(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		if (!IsBlocked2D(P, 120.f))
		{
			return GetGroundPoint(P);
		}
	}
	return GetGroundPoint(FVector2D::ZeroVector);
}

FVector AZSMapGenerator::GetBaseLocation(int32 End) const
{
	for (const FZSPoi& Poi : Pois)
	{
		if (Poi.Type == EZSPoiType::Base && Poi.Tag == End)
		{
			return GetGroundPoint(Poi.Center);
		}
	}
	return GetGroundPoint(BaseAxis * (End == 0 ? -HalfExtent * 0.72f : HalfExtent * 0.72f));
}

FVector AZSMapGenerator::GetSiteLocation(int32 Index) const
{
	for (const FZSPoi& Poi : Pois)
	{
		if (Poi.Type == EZSPoiType::Site && Poi.Tag == Index)
		{
			return GetGroundPoint(Poi.Center);
		}
	}
	return GetGroundPoint(FVector2D::ZeroVector);
}

// =====================================================================================
// Terrain
// =====================================================================================

void AZSMapGenerator::BuildTerrain()
{
	const int32 N = FMath::CeilToInt(2.f * WorldHalf / CellSize);
	const float Step = 2.f * WorldHalf / N;
	TArray<float> Heights;
	Heights.SetNumUninitialized((N + 1) * (N + 1));
	for (int32 J = 0; J <= N; ++J)
	{
		for (int32 I = 0; I <= N; ++I)
		{
			Heights[J * (N + 1) + I] = GetGroundHeight(-WorldHalf + I * Step, -WorldHalf + J * Step);
		}
	}
	auto Vertex = [&](int32 I, int32 J)
	{
		return FVector(-WorldHalf + I * Step, -WorldHalf + J * Step, Heights[J * (N + 1) + I]);
	};
	auto EmitTri = [&](const FVector& A, const FVector& B, const FVector& C)
	{
		FVector Normal = FVector::CrossProduct(B - A, C - A).GetSafeNormal();
		if (Normal.Z < 0.f)
		{
			Normal = -Normal;
		}
		const FVector Centroid = (A + B + C) / 3.f;
		Solid(Centroid).AddTri(A, B, C, FVector::UpVector, TerrainColor(Centroid, Normal));
	};
	for (int32 J = 0; J < N; ++J)
	{
		for (int32 I = 0; I < N; ++I)
		{
			const FVector P00 = Vertex(I, J), P10 = Vertex(I + 1, J), P11 = Vertex(I + 1, J + 1), P01 = Vertex(I, J + 1);
			if ((I + J) & 1)
			{
				EmitTri(P00, P10, P11);
				EmitTri(P00, P11, P01);
			}
			else
			{
				EmitTri(P00, P10, P01);
				EmitTri(P10, P11, P01);
			}
		}
	}

	// Dashed centre lines on roads, slightly above the ground.
	for (const FZSRoad& Road : Roads)
	{
		const float Length = FVector2D::Distance(Road.A, Road.B);
		const FVector2D Dir = (Road.B - Road.A) / FMath::Max(1.f, Length);
		const float Yaw = FMath::RadiansToDegrees(FMath::Atan2(Dir.Y, Dir.X));
		for (float D = 300.f; D < Length - 300.f; D += 900.f)
		{
			const FVector2D P = Road.A + Dir * D;
			if (PoiAt(P, 0.9f) && !(PoiAt(P, 0.9f)->Type == EZSPoiType::Town))
			{
				continue;
			}
			const FVector Ground = GetGroundPoint(P);
			Decor(Ground).AddBox(Ground + FVector(0.f, 0.f, 6.f), FVector(160.f, 14.f, 4.f), Yaw, ColRoadLine);
		}
	}
}

// =====================================================================================
// Building blocks
// =====================================================================================

void AZSMapGenerator::AddWall(const FVector& Origin, float Yaw, const FVector2D& LocalStart, const FVector2D& LocalEnd, float BaseZ, float Height,
	float Thickness, const TArray<FOpening>& Openings, const FColor& Color)
{
	const FVector2D Delta = LocalEnd - LocalStart;
	const float Length = static_cast<float>(Delta.Size());
	if (Length < 1.f)
	{
		return;
	}
	const FVector2D Dir = Delta / Length;
	const FVector2D Mid = (LocalStart + LocalEnd) * 0.5f;
	const float WallYaw = Yaw + FMath::RadiansToDegrees(FMath::Atan2(Dir.Y, Dir.X));

	auto Piece = [&](float From, float To, float Z0, float Z1)
	{
		if (To - From < 2.f || Z1 - Z0 < 2.f)
		{
			return;
		}
		const FVector2D LocalCenter = Mid + Dir * ((From + To) * 0.5f);
		const FVector Center = LocalToWorld(Origin, Yaw, LocalCenter.X, LocalCenter.Y, BaseZ + (Z0 + Z1) * 0.5f);
		Solid(Center).AddBox(Center, FVector((To - From) * 0.5f, Thickness * 0.5f, (Z1 - Z0) * 0.5f), WallYaw, Color);
	};

	TArray<FOpening> Sorted = Openings;
	Sorted.Sort([](const FOpening& A, const FOpening& B) { return A.Offset < B.Offset; });
	float Cursor = -Length * 0.5f;
	for (const FOpening& Op : Sorted)
	{
		const float A = FMath::Max(Cursor, Op.Offset - Op.Width * 0.5f);
		const float B = FMath::Min(Length * 0.5f, Op.Offset + Op.Width * 0.5f);
		if (B <= A)
		{
			continue;
		}
		Piece(Cursor, A, 0.f, Height);
		Piece(A, B, 0.f, Op.Bottom);
		Piece(A, B, Op.Top, Height);
		Cursor = B;
	}
	Piece(Cursor, Length * 0.5f, 0.f, Height);
}

void AZSMapGenerator::AddHouse(const FVector2D& Center, float Yaw, float Width, float Depth, int32 Floors, const FColor& WallColor, const FColor& RoofColor, FRandomStream& Rng)
{
	Floors = FMath::Clamp(Floors, 1, 2);
	Width = FMath::Max(Width, Floors > 1 ? 1000.f : 700.f);
	const FVector Origin = GetGroundPoint(Center);
	const float HW = Width * 0.5f;
	const float HD = Depth * 0.5f;
	const float FloorZ = 40.f;
	const float RampLength = 640.f;
	const float RampWidth = 170.f;

	// Foundation
	{
		const FVector C = LocalToWorld(Origin, Yaw, 0.f, 0.f, -40.f);
		Solid(C).AddBox(C, FVector(HW + 30.f, HD + 30.f, 80.f), Yaw, Shade(WallColor, 0.7f));
	}

	for (int32 Floor = 0; Floor < Floors; ++Floor)
	{
		const float Z = FloorZ + Floor * FloorHeight;
		TArray<FOpening> Front, Back, Left, Right;
		auto Window = [&](TArray<FOpening>& List, float Span)
		{
			const int32 Count = Span > 900.f ? 2 : 1;
			for (int32 Index = 0; Index < Count; ++Index)
			{
				const float Offset = Count == 1 ? 0.f : (Index == 0 ? -Span * 0.25f : Span * 0.25f);
				List.Add({ Offset + Rng.FRandRange(-40.f, 40.f), 130.f, 110.f, 230.f });
			}
		};
		if (Floor == 0)
		{
			Front.Add({ Rng.FRandRange(-HD * 0.4f, HD * 0.4f), 160.f, 0.f, 250.f });
			Back.Add({ Rng.FRandRange(-HD * 0.3f, HD * 0.3f), 150.f, 0.f, 240.f });
		}
		else
		{
			Window(Front, Depth);
			Window(Back, Depth);
		}
		Window(Right, Width);
		if (Floor == 0 || Floors == 1)
		{
			Window(Left, Width);
		}
		else
		{
			Left.Add({ 0.f, 140.f, 110.f, 230.f });
		}
		// Front (+X), back (-X), right (+Y), left (-Y)
		AddWall(Origin, Yaw, FVector2D(HW, -HD), FVector2D(HW, HD), Z, FloorHeight, WallThickness, Front, WallColor);
		AddWall(Origin, Yaw, FVector2D(-HW, HD), FVector2D(-HW, -HD), Z, FloorHeight, WallThickness, Back, WallColor);
		AddWall(Origin, Yaw, FVector2D(-HW + WallThickness * 0.5f, HD), FVector2D(HW - WallThickness * 0.5f, HD), Z, FloorHeight, WallThickness, Right, WallColor);
		AddWall(Origin, Yaw, FVector2D(-HW + WallThickness * 0.5f, -HD), FVector2D(HW - WallThickness * 0.5f, -HD), Z, FloorHeight, WallThickness, Left, WallColor);

		// Window glass strips are decor only, so bullets and players pass through.
		(void)ColWindow;
	}

	const float TopZ = FloorZ + Floors * FloorHeight;
	if (Floors == 2)
	{
		// Upper floor slab with a hole above the interior ramp along the left (-Y) wall.
		const float SlabZ = FloorZ + FloorHeight - 10.f;
		const float HoleX1 = -HW + 60.f + RampLength;
		const float HoleY1 = -HD + WallThickness + RampWidth + 30.f;
		{
			const float Y0 = HoleY1, Y1 = HD;
			const FVector C = LocalToWorld(Origin, Yaw, 0.f, (Y0 + Y1) * 0.5f, SlabZ);
			Solid(C).AddBox(C, FVector(HW, (Y1 - Y0) * 0.5f, 10.f), Yaw, Shade(WallColor, 0.8f), true);
		}
		{
			const float X0 = HoleX1, X1 = HW;
			const float Y0 = -HD, Y1 = HoleY1;
			const FVector C = LocalToWorld(Origin, Yaw, (X0 + X1) * 0.5f, (Y0 + Y1) * 0.5f, SlabZ);
			Solid(C).AddBox(C, FVector((X1 - X0) * 0.5f, (Y1 - Y0) * 0.5f, 10.f), Yaw, Shade(WallColor, 0.8f), true);
		}
		// Ramp: bottom near the middle of the room, top against the back wall.
		const float RampY = -HD + WallThickness + RampWidth * 0.5f + 10.f;
		const FVector Bottom = LocalToWorld(Origin, Yaw, HoleX1, RampY, FloorZ);
		const FVector Top = LocalToWorld(Origin, Yaw, -HW + 60.f, RampY, FloorZ + FloorHeight);
		Solid(Bottom).AddRamp(Bottom, Top, RampWidth, 16.f, ColWood);
		// Top landing against the back wall.
		const FVector Landing = LocalToWorld(Origin, Yaw, -HW + 35.f, RampY, FloorZ + FloorHeight - 10.f);
		Solid(Landing).AddBox(Landing, FVector(30.f, RampWidth * 0.5f, 10.f), Yaw, ColWood);

		// Flat roof with a parapet.
		const FVector Roof = LocalToWorld(Origin, Yaw, 0.f, 0.f, TopZ + 10.f);
		Solid(Roof).AddBox(Roof, FVector(HW + 10.f, HD + 10.f, 12.f), Yaw, RoofColor, true);
		const TArray<FOpening> None;
		AddWall(Origin, Yaw, FVector2D(HW, -HD), FVector2D(HW, HD), TopZ + 20.f, 70.f, 24.f, None, RoofColor);
		AddWall(Origin, Yaw, FVector2D(-HW, -HD), FVector2D(-HW, HD), TopZ + 20.f, 70.f, 24.f, None, RoofColor);
		AddWall(Origin, Yaw, FVector2D(-HW, HD), FVector2D(HW, HD), TopZ + 20.f, 70.f, 24.f, None, RoofColor);
		AddWall(Origin, Yaw, FVector2D(-HW, -HD), FVector2D(HW, -HD), TopZ + 20.f, 70.f, 24.f, None, RoofColor);
	}
	else
	{
		// Gable roof: ridge along local X.
		const float Over = 70.f;
		const float Pitch = FMath::DegreesToRadians(27.f);
		const float RidgeZ = TopZ + FMath::Tan(Pitch) * (HD + Over);
		const float EaveZ = TopZ - 15.f;
		const float X0 = -HW - Over, X1 = HW + Over;
		FZSMeshBuilder& B = Solid(Origin);
		for (int32 Side = -1; Side <= 1; Side += 2)
		{
			const float Y = Side * (HD + Over);
			const FVector A = LocalToWorld(Origin, Yaw, X0, Y, EaveZ);
			const FVector Bv = LocalToWorld(Origin, Yaw, X1, Y, EaveZ);
			const FVector C = LocalToWorld(Origin, Yaw, X1, 0.f, RidgeZ);
			const FVector D = LocalToWorld(Origin, Yaw, X0, 0.f, RidgeZ);
			const FVector Out = (LocalToWorld(FVector::ZeroVector, Yaw, 0.f, static_cast<float>(Side), 0.f) + FVector(0.f, 0.f, 1.6f)).GetSafeNormal();
			B.AddQuad(A, Bv, C, D, Out, RoofColor);
			const FVector Drop(0.f, 0.f, 14.f);
			B.AddQuad(A - Drop, Bv - Drop, C - Drop, D - Drop, -Out, Shade(RoofColor, 0.6f));
		}
		// Gable ends
		for (int32 End = -1; End <= 1; End += 2)
		{
			const float X = End * HW;
			const FVector A = LocalToWorld(Origin, Yaw, X, -HD, TopZ);
			const FVector Bv = LocalToWorld(Origin, Yaw, X, HD, TopZ);
			const FVector C = LocalToWorld(Origin, Yaw, X, 0.f, RidgeZ - 20.f);
			const FVector Out = LocalToWorld(FVector::ZeroVector, Yaw, static_cast<float>(End), 0.f, 0.f);
			B.AddTri(A, Bv, C, Out, WallColor);
			B.AddTri(A, Bv, C, -Out, WallColor);
		}
		// Ceiling so the inside is not open to the sky.
		const FVector Ceiling = LocalToWorld(Origin, Yaw, 0.f, 0.f, TopZ - 5.f);
		Solid(Ceiling).AddBox(Ceiling, FVector(HW, HD, 6.f), Yaw, Shade(WallColor, 0.85f), true);
	}

	// A chimney or AC unit for silhouette variety.
	if (Rng.FRand() < 0.6f)
	{
		const FVector C = LocalToWorld(Origin, Yaw, HW * 0.5f, HD * 0.4f, TopZ + 120.f);
		Solid(C).AddBox(C, FVector(45.f, 45.f, 150.f), Yaw, Shade(RoofColor, 0.75f));
	}

	AddFootprint(Center, FVector2D(HW + 30.f, HD + 30.f), Yaw, TopZ);
}

void AZSMapGenerator::AddTower(const FVector2D& Center, float Yaw, const FColor& Color)
{
	const FVector Origin = GetGroundPoint(Center);
	const float DeckZ = 650.f;
	const float Half = 260.f;
	FZSMeshBuilder& B = Solid(Origin);
	for (int32 SX = -1; SX <= 1; SX += 2)
	{
		for (int32 SY = -1; SY <= 1; SY += 2)
		{
			const FVector Leg = LocalToWorld(Origin, Yaw, SX * (Half - 25.f), SY * (Half - 25.f), (DeckZ - 150.f) * 0.5f);
			B.AddBox(Leg, FVector(22.f, 22.f, (DeckZ + 150.f) * 0.5f), Yaw, ColWoodDark);
			const FVector Post = LocalToWorld(Origin, Yaw, SX * (Half - 25.f), SY * (Half - 25.f), DeckZ + 160.f);
			B.AddBox(Post, FVector(14.f, 14.f, 150.f), Yaw, ColWoodDark);
		}
	}
	B.AddBox(LocalToWorld(Origin, Yaw, 0.f, 0.f, DeckZ), FVector(Half, Half, 12.f), Yaw, ColWood, true);
	B.AddBox(LocalToWorld(Origin, Yaw, 0.f, 0.f, DeckZ + 320.f), FVector(Half + 40.f, Half + 40.f, 14.f), Yaw, Color, true);
	const TArray<FOpening> None;
	const TArray<FOpening> Gap = { { 0.f, 200.f, 0.f, 200.f } };
	AddWall(Origin, Yaw, FVector2D(Half, -Half), FVector2D(Half, Half), DeckZ + 12.f, 95.f, 14.f, None, Color);
	AddWall(Origin, Yaw, FVector2D(-Half, Half), FVector2D(Half, Half), DeckZ + 12.f, 95.f, 14.f, None, Color);
	AddWall(Origin, Yaw, FVector2D(-Half, -Half), FVector2D(Half, -Half), DeckZ + 12.f, 95.f, 14.f, None, Color);
	AddWall(Origin, Yaw, FVector2D(-Half, -Half), FVector2D(-Half, Half), DeckZ + 12.f, 95.f, 14.f, Gap, Color);
	// Ramp up to the open (-X) side.
	const FVector RampTop = LocalToWorld(Origin, Yaw, -Half, 0.f, DeckZ + 12.f);
	const FVector RampBottom = LocalToWorld(Origin, Yaw, -Half - 1150.f, 0.f, 0.f);
	Solid(RampBottom).AddRamp(RampBottom, RampTop, 190.f, 18.f, ColWood); // (AddWall may have rehashed the chunk map)
	AddFootprint(Center, FVector2D(Half + 20.f, Half + 20.f), Yaw, DeckZ + 330.f);
	AddFootprint(Center + Dir2D(Yaw) * (-Half - 575.f), FVector2D(575.f, 100.f), Yaw, 300.f);
}

void AZSMapGenerator::AddContainer(const FVector& Base, float Yaw, const FColor& Color)
{
	const FVector Center = Base + FVector(0.f, 0.f, 130.f);
	FZSMeshBuilder& B = Solid(Center);
	B.AddBox(Center, FVector(305.f, 122.f, 130.f), Yaw, Color, true);
	// Ribs and door frame for a corrugated look.
	for (int32 Index = -4; Index <= 4; ++Index)
	{
		const FVector Rib = LocalToWorld(Center, Yaw, Index * 68.f, 0.f, 0.f);
		Decor(Rib).AddBox(Rib, FVector(6.f, 126.f, 126.f), Yaw, Shade(Color, 0.8f));
	}
	const FVector Door = LocalToWorld(Center, Yaw, 307.f, 0.f, 0.f);
	Decor(Door).AddBox(Door, FVector(4.f, 115.f, 122.f), Yaw, Shade(Color, 0.65f));
}

void AZSMapGenerator::AddCrateStack(const FVector2D& Center, float Yaw, FRandomStream& Rng)
{
	const FVector Origin = GetGroundPoint(Center);
	const int32 Count = Rng.RandRange(1, 3);
	for (int32 Index = 0; Index < Count; ++Index)
	{
		const float Size = Rng.FRandRange(55.f, 70.f);
		const FVector Offset = Index == 2 ? FVector(0.f, 0.f, 0.f) : FVector(0.f, Index * 140.f - 70.f * (Count > 1 ? 1.f : 0.f), 0.f);
		const float Z = Index == 2 ? 120.f + Size : Size - 5.f;
		const FVector C = LocalToWorld(Origin, Yaw, Offset.X, Offset.Y, Z);
		Solid(C).AddBox(C, FVector(Size), Yaw + Rng.FRandRange(-8.f, 8.f), Rng.FRand() < 0.5f ? ColWood : Shade(ColWood, 0.85f));
	}
	AddFootprint(Center, FVector2D(80.f, Count > 1 ? 150.f : 80.f), Yaw, 260.f);
}

void AZSMapGenerator::AddBarrier(const FVector2D& Center, float Yaw, float Length, float Height, const FColor& Color)
{
	const FVector Origin = GetGroundPoint(Center);
	const FVector C = Origin + FVector(0.f, 0.f, Height * 0.5f - 10.f);
	Solid(C).AddBox(C, FVector(Length * 0.5f, 28.f, Height * 0.5f + 10.f), Yaw, Color);
	AddFootprint(Center, FVector2D(Length * 0.5f, 30.f), Yaw, Height);
}

void AZSMapGenerator::AddFence(const FVector2D& A, const FVector2D& B, const FColor& Color)
{
	const float Length = FVector2D::Distance(A, B);
	if (Length < 10.f)
	{
		return;
	}
	const FVector2D Dir = (B - A) / Length;
	const float Yaw = FMath::RadiansToDegrees(FMath::Atan2(Dir.Y, Dir.X));
	for (float D = 0.f; D <= Length; D += 300.f)
	{
		const FVector P = GetGroundPoint(A + Dir * D);
		Solid(P).AddBox(P + FVector(0.f, 0.f, 50.f), FVector(10.f, 10.f, 70.f), Yaw, Color);
	}
	for (float D = 0.f; D < Length; D += 300.f)
	{
		const float Seg = FMath::Min(300.f, Length - D);
		const FVector P = GetGroundPoint(A + Dir * (D + Seg * 0.5f));
		Solid(P).AddBox(P + FVector(0.f, 0.f, 60.f), FVector(Seg * 0.5f, 5.f, 8.f), Yaw, Color);
		Solid(P).AddBox(P + FVector(0.f, 0.f, 100.f), FVector(Seg * 0.5f, 5.f, 8.f), Yaw, Color);
	}
}

void AZSMapGenerator::AddTree(const FVector& Base, FRandomStream& Rng, EZSBiome Biome)
{
	const FBiomePalette& Pal = Palette(Biome);
	const FColor Leaf = Pal.Leaves[Rng.RandRange(0, 2)];
	const float Scale = Rng.FRandRange(0.8f, 1.35f);
	if (Biome == EZSBiome::Desert)
	{
		// Cactus
		const float H = 380.f * Scale;
		Solid(Base).AddPrism(Base - FVector(0.f, 0.f, 20.f), 40.f * Scale, H, 7, Leaf, 34.f * Scale);
		for (int32 Arm = 0; Arm < 2; ++Arm)
		{
			const float Side = Arm == 0 ? 1.f : -1.f;
			const float ArmZ = H * Rng.FRandRange(0.35f, 0.6f);
			const FVector Elbow = Base + FVector(Side * 85.f * Scale, 0.f, ArmZ);
			Solid(Base).AddBox(Base + FVector(Side * 45.f * Scale, 0.f, ArmZ), FVector(45.f * Scale, 24.f * Scale, 22.f * Scale), 0.f, Leaf);
			Solid(Base).AddPrism(Elbow - FVector(0.f, 0.f, 20.f), 26.f * Scale, 150.f * Scale, 6, Leaf, 22.f * Scale);
		}
		AddFootprint(FVector2D(Base.X, Base.Y), FVector2D(60.f, 60.f), 0.f, H);
		return;
	}
	if (Biome == EZSBiome::Snow)
	{
		// Pine
		const float TrunkH = 160.f * Scale;
		Solid(Base).AddPrism(Base - FVector(0.f, 0.f, 20.f), 34.f * Scale, TrunkH + 40.f, 6, ColTrunk, 28.f * Scale);
		float Z = TrunkH;
		float R = 300.f * Scale;
		for (int32 Tier = 0; Tier < 3; ++Tier)
		{
			Decor(Base).AddCone(Base + FVector(0.f, 0.f, Z), R, 380.f * Scale, 7, Leaf, Rng.FRandRange(0.f, 60.f));
			Z += 230.f * Scale;
			R *= 0.72f;
		}
		Decor(Base).AddCone(Base + FVector(0.f, 0.f, Z + 80.f * Scale), R * 0.8f, 160.f * Scale, 7, Palette(EZSBiome::Snow).GroundA);
		AddFootprint(FVector2D(Base.X, Base.Y), FVector2D(50.f, 50.f), 0.f, Z);
		return;
	}
	// Round, chunky broadleaf
	const float TrunkH = Rng.FRandRange(300.f, 480.f) * Scale;
	Solid(Base).AddPrism(Base - FVector(0.f, 0.f, 20.f), 42.f * Scale, TrunkH + 60.f, 6, ColTrunk, 30.f * Scale);
	const int32 Blobs = Rng.RandRange(2, 3);
	for (int32 Index = 0; Index < Blobs; ++Index)
	{
		const FVector Offset(Rng.FRandRange(-120.f, 120.f) * Scale, Rng.FRandRange(-120.f, 120.f) * Scale, TrunkH + Rng.FRandRange(40.f, 220.f) * Scale);
		const float R = Rng.FRandRange(200.f, 300.f) * Scale;
		Decor(Base).AddBlob(Base + Offset, FVector(R, R, R * 0.85f), Rng.RandRange(0, 1 << 20), 0.18f, Index == 0 ? Leaf : Pal.Leaves[Rng.RandRange(0, 2)]);
	}
	AddFootprint(FVector2D(Base.X, Base.Y), FVector2D(60.f, 60.f), 0.f, TrunkH + 400.f);
}

void AZSMapGenerator::AddRock(const FVector& Base, float Size, FRandomStream& Rng)
{
	const FColor Color = BiomeAt(Base.X, Base.Y) == EZSBiome::Desert ? Palette(EZSBiome::Desert).Cliff : (Rng.FRand() < 0.5f ? ColRock : ColRockDark);
	const FVector Radius(Size * Rng.FRandRange(0.9f, 1.3f), Size * Rng.FRandRange(0.8f, 1.1f), Size * Rng.FRandRange(0.55f, 0.8f));
	Solid(Base).AddBlob(Base + FVector(0.f, 0.f, Radius.Z * 0.35f), Radius, Rng.RandRange(0, 1 << 20), 0.28f, Color);
	AddFootprint(FVector2D(Base.X, Base.Y), FVector2D(Radius.X, Radius.Y) * 0.8f, 0.f, Radius.Z);
}

void AZSMapGenerator::AddBush(const FVector& Base, FRandomStream& Rng, EZSBiome Biome)
{
	const FBiomePalette& Pal = Palette(Biome);
	const float R = Rng.FRandRange(80.f, 140.f);
	Decor(Base).AddBlob(Base + FVector(0.f, 0.f, R * 0.5f), FVector(R * 1.2f, R, R * 0.8f), Rng.RandRange(0, 1 << 20), 0.22f,
		Biome == EZSBiome::Desert ? FColor(150, 160, 90) : Pal.Leaves[Rng.RandRange(0, 2)]);
}

// =====================================================================================
// Points of interest
// =====================================================================================

void AZSMapGenerator::BuildPois()
{
	for (int32 Index = 0; Index < Pois.Num(); ++Index)
	{
		const FZSPoi& Poi = Pois[Index];
		FRandomStream Rng(Params.Seed * 31 + Index * 977);
		switch (Poi.Type)
		{
		case EZSPoiType::Town: BuildTown(Poi, Rng); break;
		case EZSPoiType::Outpost: BuildOutpost(Poi, Rng); break;
		case EZSPoiType::Farm: BuildFarm(Poi, Rng); break;
		case EZSPoiType::Ruins: BuildRuins(Poi, Rng); break;
		case EZSPoiType::Yard: BuildYard(Poi, Rng); break;
		case EZSPoiType::Base: BuildBase(Poi, Rng); break;
		case EZSPoiType::Site: BuildSite(Poi, Rng); break;
		}
	}
}

void AZSMapGenerator::BuildTown(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FVector2D Dir = Dir2D(Poi.Yaw);
	const FVector2D Perp(-Dir.Y, Dir.X);
	for (int32 Side = -1; Side <= 1; Side += 2)
	{
		for (float Along = -Poi.Radius * 0.75f; Along <= Poi.Radius * 0.75f; Along += Rng.FRandRange(1350.f, 1700.f))
		{
			const float Width = Rng.FRandRange(950.f, 1300.f);
			const float Depth = Rng.FRandRange(850.f, 1150.f);
			const float Setback = RoadHalf + 250.f + Depth * 0.5f + Rng.FRandRange(0.f, 200.f);
			const FVector2D Center = Poi.Center + Dir * Along + Perp * (Side * Setback);
			// Local +X (the door side) faces the street.
			const FVector2D Facing = -Perp * Side;
			const float Yaw = FMath::RadiansToDegrees(FMath::Atan2(Facing.Y, Facing.X));
			const int32 Floors = Rng.FRand() < 0.45f ? 2 : 1;
			AddHouse(Center, Yaw, Depth, Width, Floors, WallColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(WallColors)) - 1)], RoofColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(RoofColors)) - 1)], Rng);

			// Fence or bushes in the front yard
			if (Rng.FRand() < 0.5f)
			{
				const FVector2D YardMid = Center + Facing * (Depth * 0.5f + 160.f);
				AddFence(YardMid - Dir * (Width * 0.45f), YardMid + Dir * (Width * 0.45f), FColor(245, 245, 240));
			}
			else
			{
				AddBush(GetGroundPoint(Center + Facing * (Depth * 0.5f + 140.f) + Dir * 250.f), Rng, BiomeAt(Center.X, Center.Y));
			}
		}
	}
	// Parked cars and street lamps along the street.
	for (int32 Car = 0; Car < 4; ++Car)
	{
		const float Along = Rng.FRandRange(-Poi.Radius * 0.7f, Poi.Radius * 0.7f);
		const float Side = Rng.FRand() < 0.5f ? -1.f : 1.f;
		const FVector2D P = Poi.Center + Dir * Along + Perp * (Side * 250.f);
		const FVector Ground = GetGroundPoint(P);
		const float Yaw = Poi.Yaw + Rng.FRandRange(-10.f, 10.f);
		const FColor Paint = CarColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(CarColors)) - 1)];
		Solid(Ground).AddBox(Ground + FVector(0.f, 0.f, 70.f), FVector(230.f, 95.f, 45.f), Yaw, Paint);
		Solid(Ground).AddBox(LocalToWorld(Ground, Yaw, -20.f, 0.f, 150.f), FVector(120.f, 85.f, 38.f), Yaw, Shade(Paint, 0.8f));
		for (int32 W = 0; W < 4; ++W)
		{
			const FVector Wheel = LocalToWorld(Ground, Yaw, (W < 2 ? 150.f : -150.f), (W % 2 ? 95.f : -95.f), 32.f);
			Decor(Wheel).AddBox(Wheel, FVector(34.f, 14.f, 32.f), Yaw, FColor(40, 40, 44));
		}
		AddFootprint(P, FVector2D(230.f, 100.f), Yaw, 190.f);
	}
	for (float Along = -Poi.Radius * 0.8f; Along <= Poi.Radius * 0.8f; Along += 1100.f)
	{
		const FVector Ground = GetGroundPoint(Poi.Center + Dir * Along + Perp * (RoadHalf + 60.f));
		Solid(Ground).AddPrism(Ground, 10.f, 520.f, 6, ColMetal);
		Decor(Ground).AddBox(Ground + FVector(0.f, 0.f, 525.f), FVector(50.f, 22.f, 10.f), Poi.Yaw, FColor(255, 240, 180));
	}
}

void AZSMapGenerator::BuildOutpost(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FColor Accent = RoofColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(RoofColors)) - 1)];
	AddTower(Poi.Center + Dir2D(Poi.Yaw) * 500.f, Poi.Yaw, Accent);
	AddTower(Poi.Center - Dir2D(Poi.Yaw + 70.f) * 1100.f, Poi.Yaw + 160.f, Accent);
	AddHouse(Poi.Center + Dir2D(Poi.Yaw + 120.f) * 1000.f, Poi.Yaw + 120.f, 900.f, 800.f, 1, FColor(150, 160, 140), Accent, Rng);
	// Ring of barriers with gaps
	const int32 Segments = 14;
	for (int32 Index = 0; Index < Segments; ++Index)
	{
		if (Index % 4 == 0)
		{
			continue;
		}
		const float Angle = Poi.Yaw + Index * 360.f / Segments;
		const FVector2D P = Poi.Center + Dir2D(Angle) * (Poi.Radius * 0.92f);
		AddBarrier(P, Angle + 90.f, 600.f, 120.f, Index % 2 ? ColBarrier : ColSandbag);
	}
	for (int32 Index = 0; Index < 6; ++Index)
	{
		const FVector2D P = Poi.Center + Dir2D(Rng.FRandRange(0.f, 360.f)) * Rng.FRandRange(300.f, Poi.Radius * 0.75f);
		if (!IsBlocked2D(P, 120.f))
		{
			AddCrateStack(P, Rng.FRandRange(0.f, 360.f), Rng);
		}
	}
}

void AZSMapGenerator::BuildFarm(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FVector2D Dir = Dir2D(Poi.Yaw);
	const FVector2D Perp(-Dir.Y, Dir.X);
	// Barn and farmhouse on the -X half, fields on the +X half.
	const FVector2D BarnCenter = Poi.Center - Dir * (Poi.Radius * 0.45f);
	AddHouse(BarnCenter, Poi.Yaw, 1700.f, 1200.f, 1, FColor(196, 58, 44), FColor(245, 245, 240), Rng);
	AddHouse(BarnCenter + Perp * 1700.f, Poi.Yaw + 90.f, 1100.f, 900.f, 2, WallColors[Rng.RandRange(0, 3)], RoofColors[Rng.RandRange(0, 2)], Rng);
	// Silo
	const FVector Silo = GetGroundPoint(BarnCenter - Perp * 1300.f);
	Solid(Silo).AddPrism(Silo - FVector(0.f, 0.f, 20.f), 260.f, 1000.f, 10, FColor(210, 214, 220));
	Solid(Silo).AddCone(Silo + FVector(0.f, 0.f, 980.f), 280.f, 260.f, 10, FColor(196, 58, 44));
	AddFootprint(FVector2D(Silo.X, Silo.Y), FVector2D(260.f, 260.f), 0.f, 1200.f);
	// Hay bales in the field
	for (int32 Index = 0; Index < 9; ++Index)
	{
		const FVector2D P = Poi.Center + Dir * Rng.FRandRange(300.f, Poi.Radius * 0.8f) + Perp * Rng.FRandRange(-Poi.Radius * 0.7f, Poi.Radius * 0.7f);
		if (IsBlocked2D(P, 150.f))
		{
			continue;
		}
		const FVector Ground = GetGroundPoint(P);
		Solid(Ground).AddPrism(Ground - FVector(0.f, 0.f, 10.f), 110.f, 150.f, 8, ColHay);
		AddFootprint(P, FVector2D(110.f, 110.f), 0.f, 150.f);
	}
	// Crop rows (decor)
	for (float Along = 200.f; Along < Poi.Radius * 0.8f; Along += 300.f)
	{
		for (float Across = -Poi.Radius * 0.7f; Across < Poi.Radius * 0.7f; Across += 260.f)
		{
			const FVector2D P = Poi.Center + Dir * Along + Perp * Across;
			if (IsBlocked2D(P, 60.f))
			{
				continue;
			}
			const FVector Ground = GetGroundPoint(P);
			Decor(Ground).AddCone(Ground, 55.f, 120.f, 5, FColor(110, 170, 60));
		}
	}
	// Fence around the field
	const FVector2D C0 = Poi.Center + Dir * 100.f - Perp * Poi.Radius * 0.8f;
	const FVector2D C1 = Poi.Center + Dir * Poi.Radius * 0.85f - Perp * Poi.Radius * 0.8f;
	const FVector2D C2 = Poi.Center + Dir * Poi.Radius * 0.85f + Perp * Poi.Radius * 0.8f;
	const FVector2D C3 = Poi.Center + Dir * 100.f + Perp * Poi.Radius * 0.8f;
	AddFence(C0, C1, ColWood);
	AddFence(C1, C2, ColWood);
	AddFence(C2, C3, ColWood);
}

void AZSMapGenerator::BuildRuins(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FColor Stone(176, 168, 152);
	const int32 Blocks = Rng.RandRange(3, 5);
	for (int32 Block = 0; Block < Blocks; ++Block)
	{
		const FVector2D Center = Poi.Center + Dir2D(Poi.Yaw + Block * 360.f / Blocks) * Rng.FRandRange(500.f, Poi.Radius * 0.6f);
		const float Yaw = Poi.Yaw + Rng.FRandRange(-15.f, 15.f);
		const FVector Origin = GetGroundPoint(Center);
		const float HW = Rng.FRandRange(400.f, 650.f);
		const float HD = Rng.FRandRange(350.f, 550.f);
		const FVector2D Corners[4] = { FVector2D(-HW, -HD), FVector2D(HW, -HD), FVector2D(HW, HD), FVector2D(-HW, HD) };
		for (int32 Edge = 0; Edge < 4; ++Edge)
		{
			if (Rng.FRand() < 0.25f)
			{
				continue; // collapsed wall
			}
			const float Height = Rng.FRandRange(120.f, 420.f);
			TArray<FOpening> Holes;
			Holes.Add({ Rng.FRandRange(-150.f, 150.f), Rng.FRandRange(160.f, 260.f), Rng.FRand() < 0.5f ? 0.f : 100.f, 600.f });
			AddWall(Origin, Yaw, Corners[Edge], Corners[(Edge + 1) % 4], -20.f, Height + 20.f, 40.f, Holes, Stone);
		}
		AddFootprint(Center, FVector2D(HW, HD), Yaw, 300.f);
	}
	for (int32 Index = 0; Index < 8; ++Index)
	{
		const FVector2D P = Poi.Center + Dir2D(Rng.FRandRange(0.f, 360.f)) * Rng.FRandRange(200.f, Poi.Radius * 0.9f);
		if (IsBlocked2D(P, 100.f))
		{
			continue;
		}
		const FVector Ground = GetGroundPoint(P);
		if (Rng.FRand() < 0.5f)
		{
			const float H = Rng.FRandRange(150.f, 600.f);
			Solid(Ground).AddPrism(Ground - FVector(0.f, 0.f, 20.f), 55.f, H, 8, Stone);
			AddFootprint(P, FVector2D(55.f, 55.f), 0.f, H);
		}
		else
		{
			AddRock(Ground, Rng.FRandRange(80.f, 160.f), Rng);
		}
	}
}

void AZSMapGenerator::BuildYard(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FVector2D Dir = Dir2D(Poi.Yaw);
	const FVector2D Perp(-Dir.Y, Dir.X);
	for (float Row = -Poi.Radius * 0.65f; Row <= Poi.Radius * 0.65f; Row += 750.f)
	{
		for (float Col = -Poi.Radius * 0.6f; Col <= Poi.Radius * 0.6f; Col += 900.f)
		{
			if (Rng.FRand() < 0.3f)
			{
				continue; // lanes
			}
			const FVector2D P = Poi.Center + Dir * Col + Perp * Row;
			const float Yaw = Poi.Yaw + (Rng.FRand() < 0.15f ? 90.f : 0.f);
			const FVector Ground = GetGroundPoint(P);
			AddContainer(Ground, Yaw, ContainerColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(ContainerColors)) - 1)]);
			float Height = 260.f;
			if (Rng.FRand() < 0.35f)
			{
				AddContainer(Ground + FVector(0.f, 0.f, 260.f), Yaw + Rng.FRandRange(-4.f, 4.f), ContainerColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(ContainerColors)) - 1)]);
				Height = 520.f;
			}
			AddFootprint(P, FVector2D(305.f, 122.f), Yaw, Height);
		}
	}
	for (int32 Index = 0; Index < 5; ++Index)
	{
		const FVector2D P = Poi.Center + Dir2D(Rng.FRandRange(0.f, 360.f)) * Rng.FRandRange(200.f, Poi.Radius * 0.8f);
		if (!IsBlocked2D(P, 150.f))
		{
			AddCrateStack(P, Rng.FRandRange(0.f, 360.f), Rng);
		}
	}
}

void AZSMapGenerator::BuildBase(const FZSPoi& Poi, FRandomStream& Rng)
{
	const bool bTeamColors = Params.Mode == EZSMode::CTF;
	const FColor Accent = bTeamColors ? ZS::TeamColor(Poi.Tag).ToFColor(true) : FColor(120, 130, 100);
	const FVector2D Dir = Dir2D(Poi.Yaw); // towards the map centre
	const FVector2D Perp(-Dir.Y, Dir.X);
	// Bunkers behind the flag, flanking it.
	AddHouse(Poi.Center - Dir * 1300.f + Perp * 900.f, Poi.Yaw, 1100.f, 900.f, 1, FColor(150, 156, 140), Accent, Rng);
	AddHouse(Poi.Center - Dir * 1300.f - Perp * 900.f, Poi.Yaw, 1100.f, 900.f, 2, FColor(150, 156, 140), Accent, Rng);
	// Forward cover line
	for (int32 Index = -2; Index <= 2; ++Index)
	{
		const FVector2D P = Poi.Center + Dir * 1500.f + Perp * (Index * 700.f + Rng.FRandRange(-80.f, 80.f));
		AddBarrier(P, Poi.Yaw + 90.f + Rng.FRandRange(-10.f, 10.f), 420.f, 115.f, Index % 2 ? ColBarrier : ColSandbag);
	}
	for (int32 Index = 0; Index < 4; ++Index)
	{
		const FVector2D P = Poi.Center + Dir2D(Poi.Yaw + 45.f + Index * 90.f) * Rng.FRandRange(700.f, 1100.f);
		if (!IsBlocked2D(P, 150.f))
		{
			AddCrateStack(P, Rng.FRandRange(0.f, 360.f), Rng);
		}
	}
	// Flag poles with banners at the base corners
	for (int32 Side = -1; Side <= 1; Side += 2)
	{
		const FVector Pole = GetGroundPoint(Poi.Center - Dir * 600.f + Perp * (Side * 1500.f));
		Solid(Pole).AddPrism(Pole, 12.f, 900.f, 6, ColMetal);
		Decor(Pole).AddBox(Pole + FVector(Dir.X * 110.f, Dir.Y * 110.f, 780.f), FVector(110.f, 4.f, 70.f), Poi.Yaw, Accent);
	}
}

void AZSMapGenerator::BuildSite(const FZSPoi& Poi, FRandomStream& Rng)
{
	const FVector Center = GetGroundPoint(Poi.Center);
	// Hazard pad around the plant zone.
	Decor(Center).AddBox(Center + FVector(0.f, 0.f, 4.f), FVector(330.f, 330.f, 4.f), Poi.Yaw, FColor(236, 190, 40));
	Decor(Center).AddBox(Center + FVector(0.f, 0.f, 6.f), FVector(270.f, 270.f, 4.f), Poi.Yaw, FColor(60, 60, 66));
	// Cover around it
	for (int32 Index = 0; Index < 7; ++Index)
	{
		const float Angle = Poi.Yaw + Index * 360.f / 7.f + Rng.FRandRange(-15.f, 15.f);
		const FVector2D P = Poi.Center + Dir2D(Angle) * Rng.FRandRange(650.f, 1100.f);
		if (Index % 3 == 0)
		{
			AddContainer(GetGroundPoint(P), Angle + 90.f, ContainerColors[Rng.RandRange(0, static_cast<int32>(UE_ARRAY_COUNT(ContainerColors)) - 1)]);
			AddFootprint(P, FVector2D(305.f, 122.f), Angle + 90.f, 260.f);
		}
		else if (Index % 3 == 1)
		{
			AddCrateStack(P, Angle, Rng);
		}
		else
		{
			AddBarrier(P, Angle + 90.f, 450.f, 115.f, ColBarrier);
		}
	}
}

// =====================================================================================
// Scatter, spawns, boundary, sky
// =====================================================================================

void AZSMapGenerator::BuildScatter()
{
	FRandomStream Rng(Params.Seed * 7 + 13);
	const float Area = FMath::Square(2.f * HalfExtent) / 1e8f;
	const int32 Trees = FMath::RoundToInt(Area * 16.f);
	const int32 Rocks = FMath::RoundToInt(Area * 5.f);
	const int32 Bushes = FMath::RoundToInt(Area * 14.f);
	const float Range = HalfExtent * 0.97f;

	auto Valid = [&](const FVector2D& P, float Margin)
	{
		if (RoadDistance(P) < RoadHalf + Margin) return false;
		if (PoiAt(P, 1.05f)) return false;
		if (IsBlocked2D(P, Margin)) return false;
		const float H0 = GetGroundHeight(P.X - 120.f, P.Y), H1 = GetGroundHeight(P.X + 120.f, P.Y);
		const float H2 = GetGroundHeight(P.X, P.Y - 120.f), H3 = GetGroundHeight(P.X, P.Y + 120.f);
		return FMath::Abs(H1 - H0) < 150.f && FMath::Abs(H3 - H2) < 150.f;
	};

	// Trees grow in clumps.
	for (int32 Index = 0; Index < Trees;)
	{
		const FVector2D ClumpCenter(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		const int32 InClump = Rng.RandRange(3, 9);
		for (int32 T = 0; T < InClump && Index < Trees; ++T, ++Index)
		{
			const FVector2D P = ClumpCenter + FVector2D(Rng.FRandRange(-1400.f, 1400.f), Rng.FRandRange(-1400.f, 1400.f));
			if (FMath::Max(FMath::Abs(P.X), FMath::Abs(P.Y)) > Range || !Valid(P, 200.f))
			{
				continue;
			}
			AddTree(GetGroundPoint(P), Rng, BiomeAt(P.X, P.Y));
		}
	}
	for (int32 Index = 0; Index < Rocks; ++Index)
	{
		const FVector2D P(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		if (Valid(P, 200.f))
		{
			AddRock(GetGroundPoint(P), Rng.FRandRange(90.f, 260.f), Rng);
		}
	}
	for (int32 Index = 0; Index < Bushes; ++Index)
	{
		const FVector2D P(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		if (Valid(P, 60.f))
		{
			AddBush(GetGroundPoint(P), Rng, BiomeAt(P.X, P.Y));
		}
	}
	// Trees on the mountains outside the play area (scenery only).
	const int32 OuterTrees = FMath::RoundToInt(Area * 6.f);
	for (int32 Index = 0; Index < OuterTrees; ++Index)
	{
		const FVector2D P(Rng.FRandRange(-WorldHalf, WorldHalf), Rng.FRandRange(-WorldHalf, WorldHalf));
		if (FMath::Max(FMath::Abs(P.X), FMath::Abs(P.Y)) < HalfExtent + 500.f)
		{
			continue;
		}
		AddTree(GetGroundPoint(P), Rng, BiomeAt(P.X, P.Y));
	}
	// Clouds
	if (GetNetMode() != NM_DedicatedServer)
	{
		const int32 Clouds = FMath::RoundToInt(Area * 0.8f) + 12;
		for (int32 Index = 0; Index < Clouds; ++Index)
		{
			const FVector Center(Rng.FRandRange(-WorldHalf, WorldHalf), Rng.FRandRange(-WorldHalf, WorldHalf), Rng.FRandRange(9000.f, 13000.f));
			const int32 Puffs = Rng.RandRange(3, 6);
			for (int32 Puff = 0; Puff < Puffs; ++Puff)
			{
				const float R = Rng.FRandRange(500.f, 1100.f);
				const FVector Offset(Rng.FRandRange(-1200.f, 1200.f), Rng.FRandRange(-600.f, 600.f), Rng.FRandRange(-150.f, 250.f));
				CloudBuilder.AddBlob(Center + Offset, FVector(R * 1.4f, R, R * 0.6f), Rng.RandRange(0, 1 << 20), 0.15f, ColCloud);
			}
		}
	}
}

void AZSMapGenerator::BuildSpawns()
{
	Spawns.Reset();
	FRandomStream Rng(Params.Seed * 3 + 5);
	auto AddSpawn = [&](const FVector2D& P, int32 Team, const FVector2D& LookAt)
	{
		if (IsBlocked2D(P, 120.f) || FMath::Max(FMath::Abs(P.X), FMath::Abs(P.Y)) > HalfExtent - 800.f)
		{
			return false;
		}
		FZSSpawnPoint Spawn;
		Spawn.Location = GetGroundPoint(P) + FVector(0.f, 0.f, 105.f);
		const FVector2D ToLook = LookAt - P;
		Spawn.Yaw = FMath::RadiansToDegrees(FMath::Atan2(ToLook.Y, ToLook.X));
		Spawn.Team = Team;
		Spawns.Add(Spawn);
		return true;
	};

	for (const FZSPoi& Poi : Pois)
	{
		if (Poi.Type == EZSPoiType::Base)
		{
			int32 Made = 0;
			for (int32 Try = 0; Try < 60 && Made < 12; ++Try)
			{
				const FVector2D P = Poi.Center + Dir2D(Rng.FRandRange(0.f, 360.f)) * Rng.FRandRange(500.f, 1500.f);
				Made += AddSpawn(P, Poi.Tag, FVector2D::ZeroVector) ? 1 : 0;
			}
		}
		else if (Poi.Type != EZSPoiType::Site)
		{
			int32 Made = 0;
			for (int32 Try = 0; Try < 40 && Made < 5; ++Try)
			{
				const FVector2D P = Poi.Center + Dir2D(Rng.FRandRange(0.f, 360.f)) * Rng.FRandRange(Poi.Radius * 0.4f, Poi.Radius + 700.f);
				Made += AddSpawn(P, -1, Poi.Center) ? 1 : 0;
			}
		}
	}
	const int32 Open = FMath::RoundToInt(FMath::Square(2.f * HalfExtent) / 1e8f * 3.f) + 12;
	for (int32 Index = 0; Index < Open; ++Index)
	{
		const float Range = HalfExtent - 1500.f;
		const FVector2D P(Rng.FRandRange(-Range, Range), Rng.FRandRange(-Range, Range));
		if (RoadDistance(P) > RoadHalf)
		{
			AddSpawn(P, -1, FVector2D::ZeroVector);
		}
	}
}

void AZSMapGenerator::BuildBoundary()
{
	const float Height = 40000.f;
	for (int32 Side = 0; Side < 4; ++Side)
	{
		UBoxComponent* Wall = NewObject<UBoxComponent>(this);
		const bool bX = Side < 2;
		const float Sign = (Side % 2 == 0) ? 1.f : -1.f;
		Wall->SetBoxExtent(bX ? FVector(100.f, HalfExtent + 200.f, Height) : FVector(HalfExtent + 200.f, 100.f, Height));
		Wall->SetCollisionProfileName(TEXT("BlockAll"));
		Wall->SetCollisionResponseToChannel(ZS_TRACE_WEAPON, ECR_Ignore);
		Wall->SetCollisionResponseToChannel(ECC_Visibility, ECR_Ignore);
		Wall->SetCollisionResponseToChannel(ECC_Camera, ECR_Ignore);
		Wall->SetHiddenInGame(true);
		Wall->SetupAttachment(RootComponent);
		Wall->SetRelativeLocation(bX ? FVector(Sign * (HalfExtent + 100.f), 0.f, 0.f) : FVector(0.f, Sign * (HalfExtent + 100.f), 0.f));
		Wall->RegisterComponent();
		BoundaryWalls.Add(Wall);
	}
}

void AZSMapGenerator::BuildSky()
{
	UDirectionalLightComponent* Sun = NewObject<UDirectionalLightComponent>(this, TEXT("Sun"));
	Sun->SetMobility(EComponentMobility::Movable);
	Sun->SetupAttachment(RootComponent);
	Sun->SetWorldRotation(FRotator(-46.f, SunYaw, 0.f));
	Sun->SetIntensity(9.f);
	Sun->SetLightColor(FLinearColor(1.f, 0.95f, 0.86f));
	Sun->SetAtmosphereSunLight(true);
	Sun->SetDynamicShadowDistanceMovableLight(25000.f);
	Sun->RegisterComponent();

	USkyAtmosphereComponent* Atmosphere = NewObject<USkyAtmosphereComponent>(this, TEXT("Atmosphere"));
	Atmosphere->SetupAttachment(RootComponent);
	Atmosphere->RegisterComponent();

	USkyLightComponent* SkyLight = NewObject<USkyLightComponent>(this, TEXT("SkyLight"));
	SkyLight->SetMobility(EComponentMobility::Movable);
	SkyLight->bRealTimeCapture = true;
	SkyLight->SourceType = SLS_CapturedScene;
	SkyLight->SetIntensity(1.2f);
	SkyLight->SetupAttachment(RootComponent);
	SkyLight->RegisterComponent();

	UExponentialHeightFogComponent* Fog = NewObject<UExponentialHeightFogComponent>(this, TEXT("Fog"));
	Fog->SetupAttachment(RootComponent);
	Fog->SetFogDensity(0.006f);
	Fog->SetFogHeightFalloff(0.15f);
	Fog->SetStartDistance(3000.f);
	Fog->RegisterComponent();

	UPostProcessComponent* Post = NewObject<UPostProcessComponent>(this, TEXT("Post"));
	Post->SetupAttachment(RootComponent);
	Post->bUnbound = true;
	Post->Settings.bOverride_ColorSaturation = true;
	Post->Settings.ColorSaturation = FVector4(1.18f, 1.18f, 1.18f, 1.f);
	Post->Settings.bOverride_ColorContrast = true;
	Post->Settings.ColorContrast = FVector4(1.05f, 1.05f, 1.05f, 1.f);
	Post->Settings.bOverride_BloomIntensity = true;
	Post->Settings.BloomIntensity = 0.5f;
	Post->Settings.bOverride_VignetteIntensity = true;
	Post->Settings.VignetteIntensity = 0.25f;
	Post->RegisterComponent();
}

void AZSMapGenerator::FlushChunks()
{
	UZSArt* Art = UZSArt::Get(this);
	auto MakeMesh = [&](const FZSMeshBuilder& Builder, bool bCollision, bool bShadows)
	{
		if (Builder.IsEmpty())
		{
			return;
		}
		UProceduralMeshComponent* Mesh = NewObject<UProceduralMeshComponent>(this);
		Mesh->SetupAttachment(RootComponent);
		Mesh->bUseAsyncCooking = false;
		Mesh->bUseComplexAsSimpleCollision = true;
		Mesh->SetCastShadow(bShadows);
		if (bCollision)
		{
			Mesh->SetCollisionProfileName(TEXT("BlockAll"));
		}
		else
		{
			Mesh->SetCollisionEnabled(ECollisionEnabled::NoCollision);
		}
		Builder.Build(Mesh, Art, bCollision);
		Mesh->RegisterComponent();
		MeshComponents.Add(Mesh);
	};

	int32 Triangles = 0;
	for (const TPair<int32, FZSMeshBuilder>& Pair : SolidChunks)
	{
		Triangles += Pair.Value.NumTriangles();
		MakeMesh(Pair.Value, true, true);
	}
	if (GetNetMode() != NM_DedicatedServer)
	{
		for (const TPair<int32, FZSMeshBuilder>& Pair : DecorChunks)
		{
			Triangles += Pair.Value.NumTriangles();
			MakeMesh(Pair.Value, false, true);
		}
		MakeMesh(CloudBuilder, false, false);
	}
	SolidChunks.Empty();
	DecorChunks.Empty();
	CloudBuilder.Sections.Empty();
	UE_LOG(LogZekk, Log, TEXT("Map geometry: %d triangles in %d components"), Triangles, MeshComponents.Num());
}

// =====================================================================================
// Minimap
// =====================================================================================

FColor AZSMapGenerator::MinimapColor(float X, float Y) const
{
	const float Step = 150.f;
	const float H = GetGroundHeight(X, Y);
	const FVector DX(2.f * Step, 0.f, GetGroundHeight(X + Step, Y) - GetGroundHeight(X - Step, Y));
	const FVector DY(0.f, 2.f * Step, GetGroundHeight(X, Y + Step) - GetGroundHeight(X, Y - Step));
	FVector Normal = FVector::CrossProduct(DX, DY).GetSafeNormal();
	if (Normal.Z < 0.f)
	{
		Normal = -Normal;
	}
	const FColor Base = TerrainColor(FVector(X, Y, H), Normal);
	// Simple hill shading from the north-west.
	const float Light = FMath::Clamp(0.85f + static_cast<float>(FVector::DotProduct(Normal, FVector(-0.5f, -0.5f, 0.7f).GetSafeNormal())) * 0.25f, 0.6f, 1.15f);
	return Shade(Base, Light);
}

UTexture2D* AZSMapGenerator::GetMinimapTexture()
{
	if (MinimapTexture || !bGenerated)
	{
		return MinimapTexture;
	}
	const int32 Res = 256;
	TArray<FColor> Pixels;
	Pixels.SetNumUninitialized(Res * Res);
	const float Scale = 2.f * HalfExtent / Res;
	for (int32 J = 0; J < Res; ++J)
	{
		for (int32 I = 0; I < Res; ++I)
		{
			// Texture U = +Y (east), V = -X (north at the top).
			const float X = HalfExtent - (J + 0.5f) * Scale;
			const float Y = -HalfExtent + (I + 0.5f) * Scale;
			Pixels[J * Res + I] = MinimapColor(X, Y);
		}
	}
	// Buildings and big props as dark shapes.
	for (const FZSFootprint& F : Footprints)
	{
		if (F.Extent.X < 100.f && F.Extent.Y < 100.f)
		{
			continue;
		}
		const float Reach = static_cast<float>(F.Extent.Size());
		const int32 I0 = FMath::Clamp(FMath::FloorToInt((F.Center.Y - Reach + HalfExtent) / Scale), 0, Res - 1);
		const int32 I1 = FMath::Clamp(FMath::CeilToInt((F.Center.Y + Reach + HalfExtent) / Scale), 0, Res - 1);
		const int32 J0 = FMath::Clamp(FMath::FloorToInt((HalfExtent - F.Center.X - Reach) / Scale), 0, Res - 1);
		const int32 J1 = FMath::Clamp(FMath::CeilToInt((HalfExtent - F.Center.X + Reach) / Scale), 0, Res - 1);
		for (int32 J = J0; J <= J1; ++J)
		{
			for (int32 I = I0; I <= I1; ++I)
			{
				const FVector2D P(HalfExtent - (J + 0.5f) * Scale, -HalfExtent + (I + 0.5f) * Scale);
				const FVector2D Local = (P - F.Center).GetRotated(-F.Yaw);
				if (FMath::Abs(Local.X) <= F.Extent.X && FMath::Abs(Local.Y) <= F.Extent.Y)
				{
					Pixels[J * Res + I] = FColor(62, 64, 76);
				}
			}
		}
	}

	MinimapTexture = UTexture2D::CreateTransient(Res, Res, PF_B8G8R8A8);
	if (!MinimapTexture)
	{
		return nullptr;
	}
	MinimapTexture->Filter = TF_Bilinear;
	MinimapTexture->SRGB = true;
	FTexture2DMipMap& Mip = MinimapTexture->GetPlatformData()->Mips[0];
	void* Data = Mip.BulkData.Lock(LOCK_READ_WRITE);
	FMemory::Memcpy(Data, Pixels.GetData(), Pixels.Num() * sizeof(FColor));
	Mip.BulkData.Unlock();
	MinimapTexture->UpdateResource();
	return MinimapTexture;
}
