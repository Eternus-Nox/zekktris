# For now: what a link in the start menu says about who hears the clicks on notifications.
param([string] $What, [string] $File, [string] $Class)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
[StructLayout(LayoutKind.Sequential, Pack = 4)] public struct Key { public Guid id; public uint number; }
[StructLayout(LayoutKind.Sequential)] public struct Value { public ushort kind, a, b, c; public IntPtr what, more; }
[ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IStore {
  void Count(out uint count);
  void At(uint at, out Key key);
  void Get(ref Key key, out Value value);
  void Set(ref Key key, ref Value value);
  void Commit();
}
[ComImport, Guid("00021401-0000-0000-C000-000000000046")] public class Link { }
public static class Links {
  static Key Clicks() { return new Key { id = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), number = 26 }; }
  public static string Get(string file) {
    var link = new Link();
    ((IPersistFile)link).Load(file, 0);
    Key key = Clicks(); Value value;
    ((IStore)link).Get(ref key, out value);
    return value.kind == 72 ? ((Guid)Marshal.PtrToStructure(value.what, typeof(Guid))).ToString("B") : "nobody (" + value.kind + ")";
  }
  public static void Set(string file, string id) {
    var link = new Link();
    ((IPersistFile)link).Load(file, 2);
    Key key = Clicks();
    var value = new Value { kind = 72, what = Marshal.AllocCoTaskMem(16) };
    Marshal.StructureToPtr(new Guid(id), value.what, false);
    ((IStore)link).Set(ref key, ref value);
    ((IStore)link).Commit();
    ((IPersistFile)link).Save(file, true);
  }
}
'@
if ($What -eq 'set') { [Links]::Set($File, $Class) }
[Links]::Get($File)
