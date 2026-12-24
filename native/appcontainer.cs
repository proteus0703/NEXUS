// NEXUS sandbox helper (NEXUS-07): the job host (jobhost.cs) built together with this file into a program of its own, and
// used only when the owner has activated the AppContainer backend (src/isolation/sandbox-host.ts). C# 5 only.
//
//   --sandbox launch [--grant-read <dir>]... [--grant-write <dir>]... --appcontainer <name> <job options> -- <command line>
//       makes the profile, leaves its profile folder read only to it, gives its identity access to the listed folders,
//       and then the job host starts the program inside it with no capability. CHANGES this computer.
//   --sandbox remove --name <name> [--grant-read <dir>]... [--grant-write <dir>]...
//       takes the identity's entries off the folders and deletes the profile. CHANGES this computer.
//   --sandbox sid --name <name> | --sandbox registered --prefix <text> | --sandbox access --path <path>
//       print what they find. Change nothing.
//
// A change is made only under a name of NEXUS's own form: NEXUS.<8 hex>.<i|v>.<24 hex>.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

static partial class JobHost {
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int GetAppContainerFolderPath(string sid, out IntPtr path);
  [DllImport("userenv.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetUserProfileDirectoryW(IntPtr token, StringBuilder path, ref uint size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetKernelObjectSecurity(IntPtr handle, uint information, byte[] descriptor, uint length, out uint needed);

  const uint ChangeAccess = 0x00040000 | 0x00020000 | 0x80; // WRITE_DAC, READ_CONTROL, READ_ATTRIBUTES
  const int ReadRights = 0x1200A9;  // read and run
  const int WriteRights = 0x1301BF; // and write and delete; neither the access list nor the owner
  const int AnyWrite = 0x500D0156;  // every right that changes something, the generic ones included

  static partial void Sandbox(Dictionary<string, string> options, HashSet<string> flagged, List<string> reads, List<string> writes, ref bool handled, ref int exit) {
    var mode = options["sandbox"];
    string value;
    if (mode == "launch") Launch(options, flagged, reads, writes);
    else if (mode == "remove") { Remove(options, reads, writes); exit = 0; }
    else if (mode == "sid" && options.TryGetValue("name", out value)) { Console.WriteLine(SidOf(value).Value); exit = 0; }
    else if (mode == "registered" && options.TryGetValue("prefix", out value)) { Console.WriteLine(Texts(Registered(value))); exit = 0; }
    else if (mode == "access" && options.TryGetValue("path", out value)) { Console.WriteLine(AccessOf(value)); exit = 0; }
    else return;
    handled = true;
  }

  static string OwnName(string name) {
    if (name == null || !Regex.IsMatch(name, @"^NEXUS\.[0-9a-f]{8}\.[iv]\.[0-9a-f]{24}\z")) throw new Failure("sandbox: " + name + " is not an identity of NEXUS's");
    return name;
  }

  static SecurityIdentifier SidOf(string name) {
    IntPtr pointer;
    if (DeriveAppContainerSidFromAppContainerName(name, out pointer) != 0) throw new Failure("sandbox: there is no identity for " + name);
    return new SecurityIdentifier(pointer);
  }

  // ---- access lists -------------------------------------------------------------------------------------------------
  // One handle at a time, with nothing propagated by the system: a link put into the tree meanwhile leads nowhere.

  static RawSecurityDescriptor AccessList(IntPtr handle, string path) {
    uint needed;
    GetKernelObjectSecurity(handle, 4 /* the DACL */, null, 0, out needed);
    var bytes = new byte[needed];
    Check(needed > 0 && GetKernelObjectSecurity(handle, 4, bytes, needed, out needed), "sandbox: cannot read the access list of " + path);
    return new RawSecurityDescriptor(bytes, 0);
  }

  static void Store(IntPtr handle, string path, RawSecurityDescriptor descriptor) {
    if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0)
      descriptor.SetFlags(descriptor.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
    var bytes = new byte[descriptor.BinaryLength];
    descriptor.GetBinaryForm(bytes, 0);
    var pointer = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, pointer, bytes.Length);
      if (!SetKernelObjectSecurity(handle, 4, pointer) && !Removed(handle)) throw Fail("sandbox: cannot change the access list of " + path);
    } finally { Marshal.FreeHGlobal(pointer); }
  }

  static bool OpenToEverySandbox(string sid) { return sid == "S-1-15-2-1" || sid == "S-1-15-2-2" || sid.StartsWith("S-1-15-3-"); }

  // A folder every sandbox can already get into is not given to one: another run's program would be in it too.
  static void Give(IntPtr handle, string path, bool folder, SecurityIdentifier sid, int rights) {
    var descriptor = AccessList(handle, path);
    var list = descriptor.DiscretionaryAcl;
    if (list == null) throw new Failure("sandbox: " + path + " has no access list, so anything can get into it");
    int at = 0; // after the explicit entries, before the inherited ones
    for (int i = 0; i < list.Count; i++) {
      var known = list[i] as QualifiedAce;
      if (known != null && known.AceQualifier == AceQualifier.AccessAllowed && OpenToEverySandbox(known.SecurityIdentifier.Value))
        throw new Failure("sandbox: " + path + " is open to every sandbox");
      if ((list[i].AceFlags & AceFlags.Inherited) == 0) at = i + 1;
    }
    var flags = folder ? AceFlags.ObjectInherit | AceFlags.ContainerInherit : AceFlags.None;
    list.InsertAce(at, new CommonAce(flags, AceQualifier.AccessAllowed, rights, sid, false, null));
    Store(handle, path, descriptor);
  }

  static void Take(IntPtr handle, string path, SecurityIdentifier sid) {
    var descriptor = AccessList(handle, path);
    var list = descriptor.DiscretionaryAcl;
    if (list == null) return;
    bool found = false;
    for (int i = list.Count - 1; i >= 0; i--) {
      var known = list[i] as KnownAce;
      if (known != null && known.SecurityIdentifier == sid) { list.RemoveAce(i); found = true; }
    }
    if (found) Store(handle, path, descriptor);
  }

  // One change of access lists at a time: each reads a list and writes it back.
  static void Alone(Action action) {
    using (var mutex = new Mutex(false, "Local\\NexusSandboxAccess")) {
      try { if (!mutex.WaitOne(60000)) throw new Failure("sandbox: another change of access lists did not finish"); }
      catch (AbandonedMutexException) { } // held now: whoever held it died
      try { action(); } finally { mutex.ReleaseMutex(); }
    }
  }

  // ---- the profile --------------------------------------------------------------------------------------------------

  // This process has the program's environment, which points the user's folders into the run. The profile calls read
  // those variables, so they have their real values while a profile is made or deleted.
  static void WithUserFolders(Action action) {
    IntPtr token;
    Check(OpenProcessToken(GetCurrentProcess(), 0x8, out token), "sandbox: token");
    var profile = new StringBuilder(32767);
    uint size = (uint)profile.Capacity;
    Check(GetUserProfileDirectoryW(token, profile, ref size), "sandbox: the user's folder");
    var values = new Dictionary<string, string> {
      { "USERPROFILE", profile.ToString() }, { "LOCALAPPDATA", profile + "\\AppData\\Local" }, { "APPDATA", profile + "\\AppData\\Roaming" },
    };
    var saved = new Dictionary<string, string>();
    foreach (var pair in values) {
      saved[pair.Key] = Environment.GetEnvironmentVariable(pair.Key);
      Environment.SetEnvironmentVariable(pair.Key, pair.Value);
    }
    try { action(); }
    finally { foreach (var pair in saved) Environment.SetEnvironmentVariable(pair.Key, pair.Value); }
  }

  // The profile folder Windows makes is the sandbox's own to write, and nothing measures it: its identity is left with
  // reading only, and that is looked at again.
  static string Seal(SecurityIdentifier sid) {
    IntPtr pointer;
    int result = GetAppContainerFolderPath(sid.Value, out pointer);
    if (result != 0) throw new Failure("sandbox: the profile folder is unknown (0x" + result.ToString("x8") + ")");
    var folder = Marshal.PtrToStringUni(pointer);
    Marshal.FreeCoTaskMem(pointer);
    var whole = Path.GetDirectoryName(folder); // the identity's folder, with the program's inside it
    Walk(whole, "sandbox", ChangeAccess, false, (handle, path, isFolder) => {
      var descriptor = AccessList(handle, path);
      var list = descriptor.DiscretionaryAcl;
      if (list == null) return;
      bool changed = false;
      for (int i = 0; i < list.Count; i++) {
        var known = list[i] as CommonAce;
        if (known == null || known.SecurityIdentifier != sid || known.AceQualifier != AceQualifier.AccessAllowed || (known.AccessMask & ~ReadRights) == 0) continue;
        known.AccessMask = known.AccessMask & ReadRights;
        changed = true;
      }
      if (changed) Store(handle, path, descriptor);
    });
    foreach (var path in new[] { whole, folder }) CannotWrite(path, sid);
    return folder;
  }

  static void CannotWrite(string target, SecurityIdentifier sid) {
    int error;
    var handle = Open(target, 0x00020000 | 0x80, out error);
    if (handle == new IntPtr(-1)) {
      if (Gone(error)) return;
      throw new Failure("sandbox: cannot look at " + target + " (Windows error " + error + ")");
    }
    try {
      var list = AccessList(handle, target).DiscretionaryAcl;
      if (list == null) throw new Failure("sandbox: " + target + " has no access list");
      foreach (GenericAce ace in list) {
        var known = ace as CommonAce;
        if (known != null && known.SecurityIdentifier == sid && known.AceQualifier == AceQualifier.AccessAllowed && (known.AccessMask & AnyWrite) != 0)
          throw new Failure("sandbox: " + target + " stays writable to the sandbox");
      }
    } finally { CloseHandle(handle); }
  }

  // ---- the three changes and looks ----------------------------------------------------------------------------------

  static void Launch(Dictionary<string, string> options, HashSet<string> flagged, List<string> reads, List<string> writes) {
    string name;
    options.TryGetValue("appcontainer", out name);
    OwnName(name);
    if (!options.ContainsKey("token") || options["token"] != "low") throw new Failure("sandbox: a program in a sandbox is started with the restricted token only");
    if (Tail(Environment.CommandLine) == null) throw new Failure("there is no command to run");
    WithUserFolders(() => {
      IntPtr pointer;
      // Fails for one that exists: an identity is used once.
      int result = CreateAppContainerProfile(name, name, "A program run by NEXUS", IntPtr.Zero, 0, out pointer);
      if (result != 0) throw new Failure("sandbox: the profile could not be created (0x" + result.ToString("x8") + ")");
      var sid = new SecurityIdentifier(pointer);
      var folder = Seal(sid);
      if (flagged.Contains("trial")) Environment.SetEnvironmentVariable("NEXUS_PROFILE_FOLDER", folder);
      Alone(() => {
        foreach (var root in reads) Walk(root, "sandbox", ChangeAccess, true, (handle, path, isFolder) => Give(handle, path, isFolder, sid, ReadRights));
        foreach (var root in writes) Walk(root, "sandbox", ChangeAccess, true, (handle, path, isFolder) => Give(handle, path, isFolder, sid, WriteRights));
      });
    });
  }

  static void Remove(Dictionary<string, string> options, List<string> reads, List<string> writes) {
    string name;
    options.TryGetValue("name", out name);
    var sid = SidOf(OwnName(name));
    var roots = new List<string>(reads);
    roots.AddRange(writes);
    Alone(() => {
      // A link is passed over, not followed: an entry for an identity that no longer exists lets nobody in.
      foreach (var root in roots)
        if (GetFileAttributesW(Long(root)) != 0xFFFFFFFF) Walk(root, "sandbox", ChangeAccess, false, (handle, path, isFolder) => Take(handle, path, sid));
    });
    WithUserFolders(() => {
      int result = DeleteAppContainerProfile(name); // succeeds for one that is already gone
      if (result != 0) throw new Failure("sandbox: the profile could not be deleted (0x" + result.ToString("x8") + ")");
    });
  }

  static List<string> Registered(string prefix) {
    var names = new List<string>();
    using (var all = Registry.CurrentUser.OpenSubKey(@"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings")) {
      if (all == null) return names;
      foreach (var sid in all.GetSubKeyNames())
        using (var one = all.OpenSubKey(sid)) {
          var name = one == null ? null : one.GetValue("Moniker") as string;
          if (name != null && name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) names.Add(name);
        }
    }
    return names;
  }

  static string Yes(bool value) { return value ? "true" : "false"; }

  static string Entry(string sid, bool allow, int mask, bool inheritOnly) {
    return "{\"sid\":" + Text(sid) + ",\"allow\":" + Yes(allow) + ",\"read\":" + Yes((mask & unchecked((int)0x90000001)) != 0) +
      ",\"write\":" + Yes((mask & AnyWrite) != 0) + ",\"execute\":" + Yes((mask & 0x30000020) != 0) + ",\"inheritOnly\":" + Yes(inheritOnly) + "}";
  }

  static string AccessOf(string target) {
    int error;
    var handle = Open(target, 0x00020000 | 0x80, out error);
    if (handle == new IntPtr(-1)) throw new Failure("sandbox: cannot read the access list of " + target + " (Windows error " + error + ")");
    try {
      var list = AccessList(handle, target).DiscretionaryAcl;
      var entries = new List<string>();
      if (list == null) entries.Add(Entry("S-1-15-2-1", true, -1, false)); // no list lets everything in
      else foreach (GenericAce ace in list) {
        var known = ace as QualifiedAce;
        if (known != null) entries.Add(Entry(known.SecurityIdentifier.Value, known.AceQualifier == AceQualifier.AccessAllowed, known.AccessMask, (known.AceFlags & AceFlags.InheritOnly) != 0));
      }
      return "[" + string.Join(",", entries.ToArray()) + "]";
    } finally { CloseHandle(handle); }
  }
}
