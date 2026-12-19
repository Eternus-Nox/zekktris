using UnrealBuildTool;
using System.Collections.Generic;

public class ZekkStrikeTarget : TargetRules
{
	public ZekkStrikeTarget(TargetInfo Target) : base(Target)
	{
		Type = TargetType.Game;
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("ZekkStrike");
	}
}
