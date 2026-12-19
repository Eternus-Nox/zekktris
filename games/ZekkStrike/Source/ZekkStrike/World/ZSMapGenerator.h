#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "Core/ZSTypes.h"
#include "World/ZSMeshBuilder.h"
#include "ZSMapGenerator.generated.h"

class UProceduralMeshComponent;
class UTexture2D;
class UBoxComponent;

USTRUCT()
struct FZSMapParams
{
	GENERATED_BODY()

	UPROPERTY()
	int32 Seed = 0;

	UPROPERTY()
	EZSMapSize Size = EZSMapSize::Large;

	UPROPERTY()
	EZSMode Mode = EZSMode::TDM;
};

UENUM()
enum class EZSPoiType : uint8
{
	Town,
	Outpost,
	Farm,
	Ruins,
	Yard,
	Base,
	Site
};

enum class EZSBiome : uint8
{
	Meadow,
	Autumn,
	Desert,
	Snow
};

struct FZSPoi
{
	EZSPoiType Type = EZSPoiType::Town;
	FVector2D Center = FVector2D::ZeroVector;
	float Radius = 2000.f;
	float Height = 0.f;
	float Yaw = 0.f;
	/** Base: which spawn end (0/1). Site: 0 = A, 1 = B. */
	int32 Tag = -1;
	FString Name;
};

struct FZSSpawnPoint
{
	FVector Location = FVector::ZeroVector;
	float Yaw = 0.f;
	/** 0/1 = team base end, -1 = open spawn usable by anyone. */
	int32 Team = -1;
};

struct FZSRoad
{
	FVector2D A;
	FVector2D B;
	float HeightA = 0.f;
	float HeightB = 0.f;
};

/** Something solid on the ground (building, container, rock), for spawn and bot checks. */
struct FZSFootprint
{
	FVector2D Center;
	FVector2D Extent;
	float Yaw = 0.f;
	float Height = 300.f;
};

/**
 * Builds the whole battlefield from a seed: rolling low-poly terrain, biomes, roads,
 * points of interest (towns, outposts, farms, ruins, container yards, team bases, bomb
 * sites), trees, rocks, clouds, lighting and the play-area boundary.
 *
 * The server picks the seed and replicates FZSMapParams; every machine then generates
 * the exact same geometry locally (so the map costs nothing to send over the network).
 */
UCLASS()
class AZSMapGenerator : public AActor
{
	GENERATED_BODY()

public:
	AZSMapGenerator();

	virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;

	static AZSMapGenerator* Find(const UObject* WorldContext);

	/** Server: set the parameters and build. Clients build when the params replicate. */
	void ServerGenerate(const FZSMapParams& InParams);

	bool IsGenerated() const { return bGenerated; }
	const FZSMapParams& GetParams() const { return Params; }
	float GetHalfExtent() const { return HalfExtent; }
	FString GetMapName() const { return MapName; }

	float GetGroundHeight(float X, float Y) const;
	FVector GetGroundPoint(const FVector2D& XY) const { return FVector(XY.X, XY.Y, GetGroundHeight(XY.X, XY.Y)); }

	const TArray<FZSSpawnPoint>& GetSpawns() const { return Spawns; }
	const TArray<FZSPoi>& GetPois() const { return Pois; }
	const TArray<FZSRoad>& GetRoads() const { return Roads; }
	const TArray<FZSFootprint>& GetFootprints() const { return Footprints; }

	/** Team base centre for spawn end 0 or 1 (CTF flag stands, S&D spawns). */
	FVector GetBaseLocation(int32 End) const;
	/** Search & Destroy bomb sites: 0 = A, 1 = B. */
	FVector GetSiteLocation(int32 Index) const;
	/** Direction from end 0 towards end 1. */
	FVector2D GetBaseAxis() const { return BaseAxis; }

	/** True if the point is inside (or within Margin of) something solid. */
	bool IsBlocked2D(const FVector2D& Point, float Margin) const;
	/** Random walkable point in the play area, not inside anything. */
	FVector RandomOpenPoint(FRandomStream& Rng, float EdgeMargin = 2000.f) const;

	/** Top-down map for the HUD radar, built on first use. */
	UTexture2D* GetMinimapTexture();

protected:
	UFUNCTION()
	void OnRep_Params();

	UPROPERTY(ReplicatedUsing = OnRep_Params)
	FZSMapParams Params;

private:
	void Generate();
	void Plan();
	void BuildTerrain();
	void BuildPois();
	void BuildScatter();
	void BuildSpawns();
	void BuildBoundary();
	void BuildSky();
	void FlushChunks();

	// Height / colour --------------------------------------------------------
	float RawHeight(float X, float Y) const;
	float BorderHeight(float X, float Y) const;
	float RoadDistance(const FVector2D& P, float* OutRoadHeight = nullptr) const;
	EZSBiome BiomeAt(float X, float Y) const;
	FColor TerrainColor(const FVector& Centroid, const FVector& Normal) const;
	const FZSPoi* PoiAt(const FVector2D& P, float Scale = 1.f) const;

	// Builders -----------------------------------------------------------------
	FZSMeshBuilder& Solid(const FVector& At);
	FZSMeshBuilder& Decor(const FVector& At);
	int32 ChunkKey(const FVector& At) const;
	void AddFootprint(const FVector2D& Center, const FVector2D& Extent, float Yaw, float Height);

	struct FOpening
	{
		float Offset;  // along the wall, from its middle
		float Width;
		float Bottom;
		float Top;
	};
	void AddWall(const FVector& Origin, float Yaw, const FVector2D& LocalStart, const FVector2D& LocalEnd, float BaseZ, float Height, float Thickness, const TArray<FOpening>& Openings, const FColor& Color);
	void AddHouse(const FVector2D& Center, float Yaw, float Width, float Depth, int32 Floors, const FColor& WallColor, const FColor& RoofColor, FRandomStream& Rng);
	void AddTower(const FVector2D& Center, float Yaw, const FColor& Color);
	void AddContainer(const FVector& Base, float Yaw, const FColor& Color);
	void AddCrateStack(const FVector2D& Center, float Yaw, FRandomStream& Rng);
	void AddBarrier(const FVector2D& Center, float Yaw, float Length, float Height, const FColor& Color);
	void AddFence(const FVector2D& A, const FVector2D& B, const FColor& Color);
	void AddTree(const FVector& Base, FRandomStream& Rng, EZSBiome Biome);
	void AddRock(const FVector& Base, float Size, FRandomStream& Rng);
	void AddBush(const FVector& Base, FRandomStream& Rng, EZSBiome Biome);

	void BuildTown(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildOutpost(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildFarm(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildRuins(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildYard(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildBase(const FZSPoi& Poi, FRandomStream& Rng);
	void BuildSite(const FZSPoi& Poi, FRandomStream& Rng);

	FColor MinimapColor(float X, float Y) const;

	bool bGenerated = false;
	float HalfExtent = 22500.f;
	float WorldHalf = 30000.f;
	float CellSize = 500.f;
	float ChunkSize = 8000.f;
	int32 ChunksPerSide = 8;
	float TerrainAmp = 900.f;
	float TerrainScale = 9000.f;
	float SnowLine = 2200.f;
	FVector2D NoiseOffset = FVector2D::ZeroVector;
	FVector2D BaseAxis = FVector2D(1.f, 0.f);
	EZSBiome PrimaryBiome = EZSBiome::Meadow;
	EZSBiome SecondaryBiome = EZSBiome::Autumn;
	float SunYaw = 30.f;
	FString MapName;

	TArray<FZSPoi> Pois;
	TArray<FZSRoad> Roads;
	TArray<FZSSpawnPoint> Spawns;
	TArray<FZSFootprint> Footprints;

	TMap<int32, FZSMeshBuilder> SolidChunks;
	TMap<int32, FZSMeshBuilder> DecorChunks;
	FZSMeshBuilder CloudBuilder;

	UPROPERTY()
	TArray<TObjectPtr<UProceduralMeshComponent>> MeshComponents;

	UPROPERTY()
	TArray<TObjectPtr<UBoxComponent>> BoundaryWalls;

	UPROPERTY()
	TObjectPtr<UTexture2D> MinimapTexture;
};
