# For now: does a program that has a spell checker already hear of a word that another program adds?
param([string] $What, [string] $Word)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
[ComImport, Guid("B7C82D61-FBE8-4B47-9B27-6C0D2E0DE0A3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWrong { uint Start(); }
[ComImport, Guid("803E3BD4-2828-4410-8290-418D1D73C762"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAllWrong { [PreserveSig] int Next(out IWrong one); }
[ComImport, Guid("B6FD0B71-E2BC-4653-8D05-F197E412770B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IChecker {
  [return: MarshalAs(UnmanagedType.LPWStr)] string Language();
  IAllWrong Check([MarshalAs(UnmanagedType.LPWStr)] string text);
  IEnumString Suggest([MarshalAs(UnmanagedType.LPWStr)] string word);
  void Add([MarshalAs(UnmanagedType.LPWStr)] string word);
}
[ComImport, Guid("8E018A9D-2415-4677-BF08-794EA61F94BB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFactory {
  IEnumString Languages();
  int IsSupported([MarshalAs(UnmanagedType.LPWStr)] string language);
  IChecker Create([MarshalAs(UnmanagedType.LPWStr)] string language);
}
// PowerShell itself can't hold such a thing.
public static class Speller {
  static IChecker checker;
  public static void Make() {
    checker = ((IFactory)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("7AB36653-1796-484B-BDFA-E74F1DB7C1DC")))).Create("en-US");
  }
  public static void Add(string word) { checker.Add(word); }
  public static string Is(string word) {
    IWrong one;
    return checker.Check("a " + word + " word").Next(out one) == 0 ? "wrong" : "right";
  }
}
'@
[Speller]::Make()
if ($What -eq 'add') { [Speller]::Add($Word); exit 0 }
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  [Windows.Forms.Application]::DoEvents()
  [Console]::Out.WriteLine([Speller]::Is($line))
  [Console]::Out.Flush()
}
