#include "World/ZSMeshBuilder.h"
#include "Core/ZSArt.h"
#include "ProceduralMeshComponent.h"
#include "HAL/IConsoleManager.h"

bool FZSMeshBuilder::bFlipWinding = false;

static FAutoConsoleVariableRef CVarZSFlipWinding(
	TEXT("zs.FlipWinding"),
	FZSMeshBuilder::bFlipWinding,
	TEXT("Flip generated triangle winding (use if map geometry renders inside out). Takes effect on the next map."));

int32 FZSMeshBuilder::NumTriangles() const
{
	int32 Count = 0;
	for (const TPair<FColor, FSection>& Pair : Sections)
	{
		Count += Pair.Value.Triangles.Num() / 3;
	}
	return Count;
}

void FZSMeshBuilder::AddTri(const FVector& A, const FVector& B, const FVector& C, const FVector& OutwardHint, const FColor& Color)
{
	FVector Normal = FVector::CrossProduct(C - A, B - A);
	if (!Normal.Normalize(1e-6f))
	{
		return; // degenerate
	}
	FVector V1 = B;
	FVector V2 = C;
	// Unreal's front face for (A,B,C) has normal (C-A)x(B-A). Make that face OutwardHint.
	if (FVector::DotProduct(Normal, OutwardHint) < 0.f)
	{
		Swap(V1, V2);
		Normal = -Normal;
	}
	if (bFlipWinding)
	{
		Swap(V1, V2);
	}
	FSection& Section = Sections.FindOrAdd(Color);
	const int32 Base = Section.Vertices.Num();
	Section.Vertices.Add(A);
	Section.Vertices.Add(V1);
	Section.Vertices.Add(V2);
	Section.Normals.Add(Normal);
	Section.Normals.Add(Normal);
	Section.Normals.Add(Normal);
	Section.Triangles.Add(Base);
	Section.Triangles.Add(Base + 1);
	Section.Triangles.Add(Base + 2);
}

void FZSMeshBuilder::AddQuad(const FVector& A, const FVector& B, const FVector& C, const FVector& D, const FVector& OutwardHint, const FColor& Color)
{
	AddTri(A, B, C, OutwardHint, Color);
	AddTri(A, C, D, OutwardHint, Color);
}

void FZSMeshBuilder::AddBox(const FVector& Center, const FVector& Extent, float Yaw, const FColor& Color, bool bBottom)
{
	const FQuat Q(FVector::UpVector, FMath::DegreesToRadians(Yaw));
	const FVector X = Q.RotateVector(FVector(Extent.X, 0.f, 0.f));
	const FVector Y = Q.RotateVector(FVector(0.f, Extent.Y, 0.f));
	const FVector Z(0.f, 0.f, Extent.Z);
	const FVector P[8] = {
		Center - X - Y - Z, Center + X - Y - Z, Center + X + Y - Z, Center - X + Y - Z,
		Center - X - Y + Z, Center + X - Y + Z, Center + X + Y + Z, Center - X + Y + Z };
	const FVector XN = X.GetSafeNormal();
	const FVector YN = Y.GetSafeNormal();
	AddQuad(P[4], P[5], P[6], P[7], FVector::UpVector, Color);
	if (bBottom)
	{
		AddQuad(P[0], P[1], P[2], P[3], -FVector::UpVector, Color);
	}
	AddQuad(P[1], P[2], P[6], P[5], XN, Color);
	AddQuad(P[0], P[3], P[7], P[4], -XN, Color);
	AddQuad(P[2], P[3], P[7], P[6], YN, Color);
	AddQuad(P[0], P[1], P[5], P[4], -YN, Color);
}

void FZSMeshBuilder::AddBoxRot(const FVector& Center, const FVector& Extent, const FRotator& Rotation, const FColor& Color)
{
	const FQuat Q = Rotation.Quaternion();
	const FVector X = Q.RotateVector(FVector(Extent.X, 0.f, 0.f));
	const FVector Y = Q.RotateVector(FVector(0.f, Extent.Y, 0.f));
	const FVector Z = Q.RotateVector(FVector(0.f, 0.f, Extent.Z));
	const FVector P[8] = {
		Center - X - Y - Z, Center + X - Y - Z, Center + X + Y - Z, Center - X + Y - Z,
		Center - X - Y + Z, Center + X - Y + Z, Center + X + Y + Z, Center - X + Y + Z };
	const FVector XN = X.GetSafeNormal(), YN = Y.GetSafeNormal(), ZN = Z.GetSafeNormal();
	AddQuad(P[4], P[5], P[6], P[7], ZN, Color);
	AddQuad(P[0], P[1], P[2], P[3], -ZN, Color);
	AddQuad(P[1], P[2], P[6], P[5], XN, Color);
	AddQuad(P[0], P[3], P[7], P[4], -XN, Color);
	AddQuad(P[2], P[3], P[7], P[6], YN, Color);
	AddQuad(P[0], P[1], P[5], P[4], -YN, Color);
}

void FZSMeshBuilder::AddPrism(const FVector& Base, float Radius, float Height, int32 Sides, const FColor& Color, float TopRadius, float Yaw)
{
	Sides = FMath::Max(3, Sides);
	if (TopRadius < 0.f)
	{
		TopRadius = Radius;
	}
	const FVector Top = Base + FVector(0.f, 0.f, Height);
	for (int32 Index = 0; Index < Sides; ++Index)
	{
		const float A0 = FMath::DegreesToRadians(Yaw) + 2.f * PI * Index / Sides;
		const float A1 = FMath::DegreesToRadians(Yaw) + 2.f * PI * (Index + 1) / Sides;
		const FVector D0(FMath::Cos(A0), FMath::Sin(A0), 0.f);
		const FVector D1(FMath::Cos(A1), FMath::Sin(A1), 0.f);
		const FVector Out = (D0 + D1).GetSafeNormal();
		AddQuad(Base + D0 * Radius, Base + D1 * Radius, Top + D1 * TopRadius, Top + D0 * TopRadius, Out, Color);
		if (TopRadius > 1.f)
		{
			AddTri(Top, Top + D0 * TopRadius, Top + D1 * TopRadius, FVector::UpVector, Color);
		}
	}
}

void FZSMeshBuilder::AddCone(const FVector& Base, float Radius, float Height, int32 Sides, const FColor& Color, float Yaw)
{
	Sides = FMath::Max(3, Sides);
	const FVector Tip = Base + FVector(0.f, 0.f, Height);
	for (int32 Index = 0; Index < Sides; ++Index)
	{
		const float A0 = FMath::DegreesToRadians(Yaw) + 2.f * PI * Index / Sides;
		const float A1 = FMath::DegreesToRadians(Yaw) + 2.f * PI * (Index + 1) / Sides;
		const FVector P0 = Base + FVector(FMath::Cos(A0), FMath::Sin(A0), 0.f) * Radius;
		const FVector P1 = Base + FVector(FMath::Cos(A1), FMath::Sin(A1), 0.f) * Radius;
		const FVector Mid = (P0 + P1) * 0.5f;
		const FVector Out = ((Mid - Base).GetSafeNormal() + FVector(0.f, 0.f, Radius / FMath::Max(Height, 1.f))).GetSafeNormal();
		AddTri(P0, P1, Tip, Out, Color);
		AddTri(Base, P1, P0, -FVector::UpVector, Color);
	}
}

void FZSMeshBuilder::AddBlob(const FVector& Center, const FVector& Radius, int32 Seed, float Jitter, const FColor& Color)
{
	// Octahedron subdivided once and jittered: 32 faces of chunky goodness.
	static const FVector Oct[6] = {
		FVector(1, 0, 0), FVector(-1, 0, 0), FVector(0, 1, 0), FVector(0, -1, 0), FVector(0, 0, 1), FVector(0, 0, -1) };
	static const int32 Faces[8][3] = {
		{4, 0, 2}, {4, 2, 1}, {4, 1, 3}, {4, 3, 0}, {5, 2, 0}, {5, 1, 2}, {5, 3, 1}, {5, 0, 3} };

	FRandomStream Rng(Seed);
	auto Jit = [&](const FVector& Unit)
	{
		// Deterministic per direction so shared edges stay welded.
		const int32 Hash = HashCombine(GetTypeHash(FIntVector(FMath::RoundToInt(Unit.X * 100), FMath::RoundToInt(Unit.Y * 100), FMath::RoundToInt(Unit.Z * 100))), Seed);
		FRandomStream Local(Hash);
		const float Scale = 1.f + Local.FRandRange(-Jitter, Jitter);
		return Center + Unit * Radius * Scale;
	};
	for (const int32* Face : Faces)
	{
		const FVector A = Oct[Face[0]];
		const FVector B = Oct[Face[1]];
		const FVector C = Oct[Face[2]];
		const FVector AB = (A + B).GetSafeNormal();
		const FVector BC = (B + C).GetSafeNormal();
		const FVector CA = (C + A).GetSafeNormal();
		const FVector Tris[4][3] = { {A, AB, CA}, {AB, B, BC}, {CA, BC, C}, {AB, BC, CA} };
		for (const FVector* T : Tris)
		{
			const FVector Out = (T[0] + T[1] + T[2]).GetSafeNormal();
			AddTri(Jit(T[0]), Jit(T[1]), Jit(T[2]), Out, Color);
		}
	}
	(void)Rng;
}

void FZSMeshBuilder::AddRamp(const FVector& Start, const FVector& End, float Width, float Thickness, const FColor& Color)
{
	const FVector Flat = FVector(End.X - Start.X, End.Y - Start.Y, 0.f);
	const FVector Side = FVector::CrossProduct(Flat.GetSafeNormal(), FVector::UpVector) * (Width * 0.5f);
	const FVector Down(0.f, 0.f, Thickness);
	const FVector S0 = Start - Side, S1 = Start + Side, E0 = End - Side, E1 = End + Side;
	const FVector Up = FVector::UpVector;
	AddQuad(S0, S1, E1, E0, Up, Color);
	AddQuad(S0 - Down, S1 - Down, E1 - Down, E0 - Down, -Up, Color);
	AddQuad(S0, E0, E0 - Down, S0 - Down, -Side, Color);
	AddQuad(S1, E1, E1 - Down, S1 - Down, Side, Color);
	AddQuad(E0, E1, E1 - Down, E0 - Down, Flat, Color);
	AddQuad(S0, S1, S1 - Down, S0 - Down, -Flat, Color);
}

void FZSMeshBuilder::Build(UProceduralMeshComponent* Mesh, UZSArt* Art, bool bCollision) const
{
	if (!Mesh)
	{
		return;
	}
	int32 SectionIndex = 0;
	const TArray<FVector2D> NoUV;
	const TArray<FColor> NoColors;
	const TArray<FProcMeshTangent> NoTangents;
	for (const TPair<FColor, FSection>& Pair : Sections)
	{
		const FSection& Section = Pair.Value;
		if (Section.Triangles.Num() == 0)
		{
			continue;
		}
		Mesh->CreateMeshSection(SectionIndex, Section.Vertices, Section.Triangles, Section.Normals, NoUV, NoColors, NoTangents, bCollision);
		if (Art)
		{
			Mesh->SetMaterial(SectionIndex, Art->GetColor(FLinearColor::FromSRGBColor(Pair.Key)));
		}
		++SectionIndex;
	}
}
