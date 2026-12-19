#pragma once

#include "CoreMinimal.h"

class UProceduralMeshComponent;
class UZSArt;

/**
 * Collects flat-shaded, single-colour triangles (low-poly, Fortnite-ish look) and
 * turns them into ProceduralMeshComponent sections, one section per colour.
 *
 * Winding: every primitive is emitted with a known outward direction, and AddTri
 * orders the vertices so that face points that way. If faces ever render inside
 * out on a new engine version, flip bFlipWinding (console: zs.FlipWinding 1).
 */
struct FZSMeshBuilder
{
	struct FSection
	{
		TArray<FVector> Vertices;
		TArray<int32> Triangles;
		TArray<FVector> Normals;
	};

	TMap<FColor, FSection> Sections;

	static bool bFlipWinding;

	bool IsEmpty() const { return Sections.Num() == 0; }
	int32 NumTriangles() const;

	/** Adds one triangle whose visible side faces OutwardHint. */
	void AddTri(const FVector& A, const FVector& B, const FVector& C, const FVector& OutwardHint, const FColor& Color);
	/** Quad A-B-C-D (in order around the edge). */
	void AddQuad(const FVector& A, const FVector& B, const FVector& C, const FVector& D, const FVector& OutwardHint, const FColor& Color);

	/** Oriented box: Center, half Extent, yaw in degrees. */
	void AddBox(const FVector& Center, const FVector& Extent, float Yaw, const FColor& Color, bool bBottom = false);
	/** Box with full rotation. */
	void AddBoxRot(const FVector& Center, const FVector& Extent, const FRotator& Rotation, const FColor& Color);
	/** Upright n-sided prism (low-poly cylinder) from Base up Height. */
	void AddPrism(const FVector& Base, float Radius, float Height, int32 Sides, const FColor& Color, float TopRadius = -1.f, float Yaw = 0.f);
	/** Cone / pyramid. */
	void AddCone(const FVector& Base, float Radius, float Height, int32 Sides, const FColor& Color, float Yaw = 0.f);
	/** Chunky low-poly blob (rocks, bushes, clouds, tree crowns). */
	void AddBlob(const FVector& Center, const FVector& Radius, int32 Seed, float Jitter, const FColor& Color);
	/** Ramp rising from Start to End (both on the ramp's centre line), Width wide. */
	void AddRamp(const FVector& Start, const FVector& End, float Width, float Thickness, const FColor& Color);

	/** Creates one mesh section per colour on Mesh. */
	void Build(UProceduralMeshComponent* Mesh, UZSArt* Art, bool bCollision) const;
};
