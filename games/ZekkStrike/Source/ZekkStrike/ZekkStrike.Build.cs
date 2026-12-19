using UnrealBuildTool;

public class ZekkStrike : ModuleRules
{
	public ZekkStrike(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;

		// Sub-folders (Core/, Weapons/, ...) are included relative to the module root.
		PublicIncludePaths.Add(ModuleDirectory);

		PublicDependencyModuleNames.AddRange(new string[]
		{
			"Core",
			"CoreUObject",
			"Engine",
			"InputCore",
			"EnhancedInput",
			"AIModule",
			"NetCore",
			"ProceduralMeshComponent",
			"OnlineSubsystem",
			"OnlineSubsystemUtils",
			// UDP ping probes between party members (Online/ZSPingProbe)
			"Sockets",
			"Networking"
		});
	}
}
