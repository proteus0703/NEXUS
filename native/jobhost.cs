// NEXUS job host (NEXUS-06). Runs ONE program inside a Windows Job Object and, when asked, with a restricted token at
// low integrity, sharing this process's standard handles. Built on demand by src/isolation/jobhost.ts with the C# compiler
// that ships with .NET Framework (C# 5 only).
//
// What Windows then enforces: the job's committed memory, processor share and number of processes; that the whole tree
// ends with this process (and this process ends it when the one that asked for it dies); with the token, no administrator
// rights, no privileges, no write to anything that is not labelled low, and the job's user-interface limits (clipboard,
// log-off, system and display settings, desktops, global atoms, other programs' window handles) unless this process is
// itself inside a job, where Windows gives none. It does NOT stop reading files or using the network.
//
//   jobhost --report <file> --parent <pid> --cwd <dir> --memory-mb <n> --cpu-percent <n> --processes <n>
//           --duration-ms <n> --token <low|inherited> [--writable <dir>]... [--appcontainer <name>] [--pass-handles]
//           [--disk-holds <n> --disk-ceiling <n> --disk-writes <n> [--disk-received <file>]] [--trial] -- <command line>
// --disk-*: what the writable folders hold at the start, what they may hold, and what the job may write in all, in bytes.
// The job's count of bytes written is looked at every few milliseconds, and the program is ended when the folders are found
// over the ceiling or the count passes the last figure. The count takes in what goes into pipes: the file of
// --disk-received says how much the one that asked has read from the program, and that is taken off. When the program has
// ended the folders are looked at once more, named data streams and all, and what is over is reported; nothing is removed.
// This is detection after the writing, not a disk quota: Windows gives a job none. What is added without being written (a
// file extended, or mapped into memory) is not in the count.
// --pass-handles gives the program the pipes this process holds on descriptors 3 and 4 as well as its standard handles.
// --trial (readiness trials only) listens on a loopback port named to the program in NEXUS_PROBE_PORT, and reports
// whether the program reached it.
//   jobhost --unlabel <dir> [--unlabel <dir>]...   (prints the files it found with more than one name, unlabelled too)
//   jobhost --probe --report <file>
//
// Everything after " -- " is passed on exactly as received, so the program parses its arguments as if started directly.
// Exit code 97 with "error" in the report: nothing was started. This program alone never creates an AppContainer profile
// or changes an access list: the sandbox helper, built from this file and appcontainer.cs together, does (--sandbox).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

static partial class JobHost {
  // In appcontainer.cs, which only the sandbox helper is built with; without it, nothing handles these.
  static partial void Sandbox(Dictionary<string, string> options, HashSet<string> flagged, List<string> reads, List<string> writes, ref bool handled, ref int exit);

  [StructLayout(LayoutKind.Sequential)] struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e /* bytes written */, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long TotalUserTime, TotalKernelTime, ThisPeriodUserTime, ThisPeriodKernelTime; public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING_AND_IO { public ACCOUNTING Basic; public IO_COUNTERS Io; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_SIZE { public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh, SizeHigh, SizeLow; }
  [StructLayout(LayoutKind.Sequential)] struct CPU_RATE { public uint ControlFlags; public uint CpuRate; }
  [StructLayout(LayoutKind.Sequential)] struct UI_RESTRICTIONS { public uint Classes; }
  [StructLayout(LayoutKind.Sequential)] struct COMPLETION_PORT { public IntPtr Key; public IntPtr Port; }
  [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_INFO { public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written; public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct FIND_DATA { public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written; public uint SizeHigh, SizeLow, Reserved0, Reserved1; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName; }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr FindFirstFileW(string pattern, out FIND_DATA data);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool FindNextFileW(IntPtr search, out FIND_DATA data);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FindClose(IntPtr search);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STREAM_DATA { public long Size; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 296)] public string Name; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr FindFirstStreamW(string name, int level, out STREAM_DATA data, uint flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool FindNextStreamW(IntPtr search, out STREAM_DATA data);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFileAttributesW(string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetFileAttributesExW(string name, int level, out FILE_SIZE data);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateWaitableTimerExW(IntPtr sa, IntPtr name, uint flags, uint access);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetWaitableTimer(IntPtr timer, ref long due, int periodMs, IntPtr routine, IntPtr argument, bool resume);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr process);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern void GetStartupInfoW(out STARTUPINFO info);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int len, IntPtr got);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, IntPtr key, uint threads);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr overlapped, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool MoveFileExW(string from, string to, uint flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr h, out FILE_INFO info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFinalPathNameByHandleW(IntPtr h, StringBuilder path, uint length, uint flags);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, [In] SID_AND_ATTRIBUTES[] disable, uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int cls, IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int got);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr acl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr handle, uint information, IntPtr descriptor);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);

  const int NotStarted = 97;
  // Every user-interface limit a job has: handles, clipboard read and write, system parameters, display settings, global
  // atoms, desktop, exit Windows.
  const uint AllUiLimits = 0xFF;

  class Failure : Exception { public Failure(string what) : base(what) { } }
  static Exception Fail(string what) { return new Failure(what + " (Windows error " + Marshal.GetLastWin32Error() + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message + ")"); }
  static void Check(bool ok, string what) { if (!ok) throw Fail(what); }

  // ---- the report ---------------------------------------------------------------------------------------------------

  static string reportPath;
  static int childPid;
  static string state = "starting", integrity, endedBy, error;
  static ulong peakMemory, cpuMs;
  static uint totalProcesses;
  static readonly List<string> hits = new List<string>();
  static readonly List<string> seen = new List<string>(); // what was looked at on the program before it ran
  static string appContainer;
  static uint? uiLimits; // for a program with the restricted token: what its job was read back to hold
  static bool? loopbackReached; // in a trial: whether the program connected to the port opened for that
  static string diskStop; // "growth" or "volume", when the disk watch ended the program
  static int streamsOver; // the named data streams in folders found over at the program's end
  static readonly List<string> streamNames = new List<string>(); // the largest of them

  static string Text(string value) {
    if (value == null) return "null";
    var b = new StringBuilder("\"");
    foreach (var c in value) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 32 || c > 126) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static string Texts(List<string> values) {
    var quoted = new List<string>();
    foreach (var v in values) quoted.Add(Text(v));
    return "[" + string.Join(",", quoted.ToArray()) + "]";
  }

  static void WriteReport() {
    if (reportPath == null) return;
    var json = "{\"pid\":" + (childPid == 0 ? "null" : childPid.ToString(CultureInfo.InvariantCulture)) +
      ",\"state\":" + Text(state) + ",\"integrity\":" + Text(integrity) + ",\"endedBy\":" + Text(endedBy) + ",\"error\":" + Text(error) +
      ",\"peakMemoryBytes\":" + peakMemory.ToString(CultureInfo.InvariantCulture) + ",\"cpuMs\":" + cpuMs.ToString(CultureInfo.InvariantCulture) +
      ",\"totalProcesses\":" + totalProcesses.ToString(CultureInfo.InvariantCulture) + ",\"hits\":" + Texts(hits) +
      ",\"checked\":" + Texts(seen) + (appContainer == null ? "" : ",\"appContainer\":" + Text(appContainer)) +
      (uiLimits == null ? "" : ",\"uiLimits\":" + uiLimits.Value.ToString(CultureInfo.InvariantCulture)) +
      (loopbackReached == null ? "" : ",\"loopbackReached\":" + (loopbackReached.Value ? "true" : "false")) +
      (diskStop == null ? "" : ",\"diskStop\":" + Text(diskStop)) +
      (streamsOver == 0 ? "" : ",\"streamsOver\":" + streamsOver.ToString(CultureInfo.InvariantCulture) + ",\"streams\":" + Texts(streamNames)) + "}";
    var temporary = reportPath + ".tmp";
    for (int attempt = 0; attempt < 5; attempt++) {
      try {
        File.WriteAllText(temporary, json);
        if (MoveFileExW(temporary, reportPath, 1 /* replace */)) return;
      } catch (IOException) { } catch (UnauthorizedAccessException) { }
      Thread.Sleep(10); // someone is reading it just now
    }
  }

  // ---- labels -------------------------------------------------------------------------------------------------------

  static IntPtr Descriptor(string sddl) {
    IntPtr sd;
    Check(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero), "label: descriptor");
    return sd;
  }

  // The name the system has for what the handle holds. While folders around it are being removed the system can fail to
  // put one together for a moment, so it is asked again. Null, with the error, when it cannot be had.
  static string FinalPath(IntPtr handle, out int error) {
    var path = new StringBuilder(32768);
    for (int attempt = 0; ; attempt++) {
      uint n = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
      error = n == 0 ? Marshal.GetLastWin32Error() : n < path.Capacity ? 0 : 122 /* does not fit */;
      if (error == 0) return path.ToString();
      if (!Gone(error) && !Busy(error) || attempt >= 40 || Removed(handle)) return null;
      Thread.Sleep(5);
    }
  }

  // ---- walking a tree ---------------------------------------------------------------------------------------------
  // A program of the same run may be making, moving and removing things in the tree while it is walked: what has gone is
  // passed over (what is made next inherits from its folder). Paths are used in the form that has no length limit.

  static string Long(string path) {
    if (path.StartsWith(@"\\?\")) return path;
    path = path.Replace('/', '\\');
    return path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
  }

  static bool Gone(int error) { return error == 2 || error == 3; } // no such file, no such folder
  static bool Busy(int error) { return error == 5 || error == 32 || error == 303; } // being removed, or held for a moment

  // The entry itself, never what a link points to. INVALID when it has gone; refused when it stays closed to us.
  static IntPtr Open(string path, uint access, out int error) {
    for (int attempt = 0; ; attempt++) {
      var handle = CreateFileW(Long(path), access, 7, IntPtr.Zero, 3 /* existing */, 0x02000000 | 0x00200000 /* folders; the link itself */, IntPtr.Zero);
      error = handle == new IntPtr(-1) ? Marshal.GetLastWin32Error() : 0;
      if (error == 0 || !Busy(error) || attempt >= 40) return handle;
      Thread.Sleep(5);
    }
  }

  // The names in a folder; none when it has gone.
  static List<string> Entries(string folder) {
    var names = new List<string>();
    for (int attempt = 0; ; attempt++) {
      names.Clear();
      FIND_DATA data;
      var search = FindFirstFileW(Long(folder) + "\\*", out data);
      int error = search == new IntPtr(-1) ? Marshal.GetLastWin32Error() : 0;
      if (error == 0) {
        try {
          do { if (data.Name != "." && data.Name != "..") names.Add(folder + "\\" + data.Name); } while (FindNextFileW(search, out data));
          error = Marshal.GetLastWin32Error();
        } finally { FindClose(search); }
      }
      if (error == 0 || error == 18 /* no more */ || Gone(error)) return names;
      if (!Busy(error) || attempt >= 40) throw new Failure("walk: cannot list " + folder + " (Windows error " + error + ")");
      Thread.Sleep(5);
    }
  }

  // Calls `each` with a handle on every file and folder of the tree. A link of any kind, or a file with a second name, is
  // refused (`strict`) or passed over: what is done to it would be done to something elsewhere. With `named`, which is only
  // for what takes access away, a file with a second name is handled like any other and listed there.
  static void Walk(string root, string what, uint access, bool strict, Action<IntPtr, string, bool> each, List<string> named = null) {
    string prefix = null;
    var pending = new Stack<string>();
    pending.Push(root);
    int count = 0;
    while (pending.Count > 0) {
      var path = pending.Pop();
      if (++count > 100000) throw new Failure(what + ": more than 100000 entries under " + root);
      bool top = prefix == null;
      int error;
      var handle = Open(path, access, out error);
      if (handle == new IntPtr(-1)) {
        if (!top && Gone(error)) continue;
        if (strict) throw new Failure(what + ": cannot open " + path + " (Windows error " + error + ": " + new Win32Exception(error).Message + ")");
        continue;
      }
      try {
        FILE_INFO info;
        Check(GetFileInformationByHandle(handle, out info), what + ": cannot inspect " + path);
        if (!top && info.Links == 0) continue; // removed since it was opened
        bool folder = (info.Attributes & 0x10) != 0;
        bool second = !folder && info.Links > 1;
        if ((info.Attributes & 0x400) != 0 || (second && named == null)) {
          if (strict) throw new Failure(what + ": " + path + " is a link, so nothing under " + root + " is opened to the program");
          continue;
        }
        int unnamed;
        var final = FinalPath(handle, out unnamed);
        if (final == null) {
          // What was removed meanwhile has no name to check and nothing to label; what is still there is refused.
          if (!top && (Removed(handle) || GetFileAttributesW(Long(path)) == 0xFFFFFFFF && Gone(Marshal.GetLastWin32Error()))) continue;
          throw new Failure(what + ": final path of " + path + " (Windows error " + unnamed + ": " + new Win32Exception(unnamed).Message + ")");
        }
        if (top) {
          if (!final.EndsWith(root.Substring(2), StringComparison.OrdinalIgnoreCase)) throw new Failure(what + ": " + root + " is reached through a link");
          prefix = final;
        } else if (!final.StartsWith(prefix + "\\", StringComparison.OrdinalIgnoreCase)) {
          // Removed, or moved away, while it was open; anything else is a way out of the tree.
          if (Removed(handle) || GetFileAttributesW(Long(path)) == 0xFFFFFFFF && Gone(Marshal.GetLastWin32Error())) continue;
          throw new Failure(what + ": " + path + " leads outside " + root);
        }
        if (second) named.Add(path.Substring(root.Length).TrimStart('\\').Replace('\\', '/'));
        each(handle, path, folder);
        if (folder) foreach (var entry in Entries(path)) pending.Push(entry);
      } finally { CloseHandle(handle); }
    }
  }

  static bool Removed(IntPtr handle) {
    FILE_INFO info;
    return GetFileInformationByHandle(handle, out info) && info.Links == 0;
  }

  // Sets (or with an empty label removes) the integrity label of every file and folder in the tree, one handle at a time.
  static void Label(string root, IntPtr forFolders, IntPtr forFiles, bool strict, List<string> named = null) {
    Walk(root, "label", 0x00080000 | 0x00020000 | 0x80 /* WRITE_OWNER, READ_CONTROL, READ_ATTRIBUTES */, strict, (handle, path, folder) => {
      if (!SetKernelObjectSecurity(handle, 0x10 /* label */, folder ? forFolders : forFiles) && !Removed(handle)) throw Fail("label: cannot label " + path);
    }, named);
  }

  // ---- the token ----------------------------------------------------------------------------------------------------

  static IntPtr TokenInfo(IntPtr token, int cls) {
    int size;
    GetTokenInformation(token, cls, IntPtr.Zero, 0, out size);
    var buffer = Marshal.AllocHGlobal(size);
    Check(GetTokenInformation(token, cls, buffer, size, out size), "token information");
    return buffer;
  }

  static IntPtr SidPointer(string sid) {
    var parsed = new SecurityIdentifier(sid);
    var bytes = new byte[parsed.BinaryLength];
    parsed.GetBinaryForm(bytes, 0);
    var pointer = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, pointer, bytes.Length);
    return pointer;
  }

  static uint IntegrityOf(IntPtr token) {
    var label = TokenInfo(token, 25);
    var sid = new SecurityIdentifier(Marshal.ReadIntPtr(label)).Value;
    return uint.Parse(sid.Substring(sid.LastIndexOf('-') + 1), CultureInfo.InvariantCulture);
  }

  static string LevelName(uint rid) { return rid >= 0x4000 ? "system" : rid >= 0x3000 ? "high" : rid >= 0x2000 ? "medium" : "low"; }

  // This process's own token with every privilege but traversal removed, the administrator groups usable only to refuse,
  // and integrity lowered to low. A lowered copy of one's own token needs no privilege to start a process with.
  static IntPtr RestrictedToken() {
    IntPtr own, token;
    Check(OpenProcessToken(GetCurrentProcess(), 0xF01FF, out own), "token: open");
    var disable = new[] {
      new SID_AND_ATTRIBUTES { Sid = SidPointer("S-1-5-32-544") }, // Administrators
      new SID_AND_ATTRIBUTES { Sid = SidPointer("S-1-5-114") },    // local account and member of Administrators
    };
    Check(CreateRestrictedToken(own, 1 /* DISABLE_MAX_PRIVILEGE */, (uint)disable.Length, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "token: restrict");

    // An elevated token makes Administrators the owner of what it creates, which the restricted copy may no longer use.
    var user = new SecurityIdentifier(Marshal.ReadIntPtr(TokenInfo(token, 1)));
    var ownerInfo = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(ownerInfo, SidPointer(user.Value));
    Check(SetTokenInformation(token, 4 /* owner */, ownerInfo, IntPtr.Size), "token: owner");
    bool present, defaulted;
    IntPtr acl;
    Check(GetSecurityDescriptorDacl(Descriptor("D:(A;;GA;;;" + user.Value + ")(A;;GA;;;SY)"), out present, out acl, out defaulted), "token: default access");
    var daclInfo = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(daclInfo, acl);
    Check(SetTokenInformation(token, 6 /* default DACL */, daclInfo, IntPtr.Size), "token: default access");

    var label = new SID_AND_ATTRIBUTES { Sid = SidPointer("S-1-16-4096"), Attributes = 0x20 /* integrity */ };
    var pointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)));
    Marshal.StructureToPtr(label, pointer, false);
    Check(SetTokenInformation(token, 25, pointer, Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)) + 12), "token: lower integrity");
    return token;
  }

  // ---- pipes on descriptors 3 and up --------------------------------------------------------------------------------

  // Windows hands descriptors past 2 to a program in the C runtime's block of the start-up information: a count, one
  // byte of flags for each descriptor, then one handle for each. This process's own block is passed on with only the
  // pipes left in it; 3 and 4 have to be among them.
  static IntPtr PipeBlock(List<IntPtr> inherit, List<IntPtr> passed, out short size) {
    STARTUPINFO own;
    GetStartupInfoW(out own);
    size = own.cbReserved2;
    int count = size >= 4 && own.lpReserved2 != IntPtr.Zero ? Marshal.ReadInt32(own.lpReserved2) : 0;
    if (count < 5 || size < 4 + count * (1 + IntPtr.Size)) throw new Failure("there are no pipes to pass on");
    var bytes = new byte[size];
    Marshal.Copy(own.lpReserved2, bytes, 0, size);
    var block = Marshal.AllocHGlobal(size);
    Marshal.Copy(bytes, 0, block, size);
    for (int fd = 3; fd < count; fd++) {
      int at = 4 + count + fd * IntPtr.Size;
      var handle = Marshal.ReadIntPtr(block, at);
      if ((bytes[4 + fd] & 1 /* open */) != 0 && handle != IntPtr.Zero && handle != new IntPtr(-1) && GetFileType(handle) == 3 /* pipe */) {
        Check(SetHandleInformation(handle, 1, 1), "pass the pipes on");
        if (!inherit.Contains(handle)) inherit.Add(handle);
        passed.Add(handle);
      } else {
        if (fd <= 4) throw new Failure("there are no pipes to pass on");
        Marshal.WriteByte(block, 4 + fd, 0);
        Marshal.WriteIntPtr(block, at, new IntPtr(-1));
      }
    }
    return block;
  }

  // ---- the job ------------------------------------------------------------------------------------------------------

  static IntPtr Struct(object value) {
    var pointer = Marshal.AllocHGlobal(Marshal.SizeOf(value));
    Marshal.StructureToPtr(value, pointer, false);
    return pointer;
  }

  static T Query<T>(IntPtr job, int cls) {
    int size = Marshal.SizeOf(typeof(T));
    var buffer = Marshal.AllocHGlobal(size);
    try {
      Check(QueryInformationJobObject(job, cls, buffer, size, IntPtr.Zero), "job query");
      return (T)Marshal.PtrToStructure(buffer, typeof(T));
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  static void Measure(IntPtr job, IntPtr port) {
    uint message; IntPtr key, overlapped;
    while (GetQueuedCompletionStatus(port, out message, out key, out overlapped, 0)) {
      var hit = message == 10 ? "memory" : message == 3 ? "processes" : null;
      if (hit != null && !hits.Contains(hit)) hits.Add(hit);
    }
    var limits = Query<EXTENDED_LIMIT>(job, 9);
    peakMemory = (ulong)limits.PeakJobMemoryUsed;
    var used = Query<ACCOUNTING>(job, 1);
    cpuMs = (ulong)((used.TotalUserTime + used.TotalKernelTime) / 10000);
    totalProcesses = used.TotalProcesses;
  }

  // ---- the disk watch ----------------------------------------------------------------------------------------------

  // The bytes in the named data streams of one file or folder, each also added to `found` when that is wanted. What
  // cannot be asked about counts as having none, so that one such entry does not lose the count of all the others.
  static long Streams(string path, List<KeyValuePair<long, string>> found) {
    STREAM_DATA data;
    var search = FindFirstStreamW(Long(path), 0, out data, 0);
    if (search == new IntPtr(-1)) return 0;
    long bytes = 0;
    try {
      do {
        if (data.Name == "::$DATA") continue; // the file's own content
        bytes += data.Size;
        if (found != null) found.Add(new KeyValuePair<long, string>(data.Size, path + data.Name));
      } while (FindNextStreamW(search, out data));
    } finally { FindClose(search); }
    return bytes;
  }

  // The bytes of the files under the folders as NEXUS counts them (links are not followed), and of their named streams and
  // those of the folders, which NEXUS cannot see; -1 when that cannot be told: NEXUS's own count, which takes such folders
  // for over any limit, decides then. The listing's own sizes are not used: for a file still held open they are out of date.
  static long Holds(List<string> folders, List<KeyValuePair<long, string>> found = null) {
    long bytes = 0;
    int entries = 0;
    var pending = new Stack<string>(folders);
    while (pending.Count > 0) {
      var folder = pending.Pop();
      bytes += Streams(folder, found);
      FIND_DATA data;
      var search = FindFirstFileW(Long(folder) + "\\*", out data);
      if (search == new IntPtr(-1)) { if (Gone(Marshal.GetLastWin32Error())) continue; return -1; }
      try {
        do {
          if (data.Name == "." || data.Name == "..") continue;
          if (++entries > 50000) return -1;
          if ((data.Attributes & 0x400) != 0) continue; // a link
          var path = folder + "\\" + data.Name;
          if ((data.Attributes & 0x10) != 0) { pending.Push(path); continue; }
          FILE_SIZE file;
          if (GetFileAttributesExW(Long(path), 0, out file)) bytes += ((long)file.SizeHigh << 32) | file.SizeLow;
          else if (!Gone(Marshal.GetLastWin32Error())) return -1;
          bytes += Streams(path, found);
        } while (FindNextFileW(search, out data));
        if (Marshal.GetLastWin32Error() != 18 /* no more */) return -1;
      } finally { FindClose(search); }
    }
    return bytes;
  }

  // Every process of the job, held still (or let go again), so that nothing more is written while the folders are counted.
  static List<IntPtr> Suspend(IntPtr job) {
    var held = new List<IntPtr>();
    int size = 8 + 1024 * IntPtr.Size;
    var list = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job, 3 /* process ids */, list, size, IntPtr.Zero)) return held;
      for (int i = 0; i < Marshal.ReadInt32(list, 4); i++) {
        var process = OpenProcess(0x0800 /* suspend, resume */, false, (int)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt64());
        if (process == IntPtr.Zero) continue;
        if (NtSuspendProcess(process) == 0) held.Add(process); else CloseHandle(process);
      }
    } finally { Marshal.FreeHGlobal(list); }
    return held;
  }

  static void Resume(List<IntPtr> held) {
    foreach (var process in held) { NtResumeProcess(process); CloseHandle(process); }
  }

  // Once the program has ended. What the write count does not show (a file or a stream lengthened, or mapped) is found
  // here, with the named streams, which NEXUS has no way to count or to name. Nothing is removed or shortened.
  static void Settle(DiskWatch watch) {
    var streams = new List<KeyValuePair<long, string>>();
    if (Holds(watch.Folders, streams) <= watch.Ceiling) return;
    if (diskStop == null) diskStop = "growth";
    streams.Sort((a, b) => b.Key.CompareTo(a.Key));
    streamsOver = streams.Count;
    foreach (var stream in streams) {
      if (streamNames.Count == 10) break;
      streamNames.Add(Named(watch.Folders, stream.Value));
    }
  }

  // A stream by the path of its file or folder within the writable folder that holds it, without the ":$DATA" at its end.
  static string Named(List<string> folders, string stream) {
    var name = stream.EndsWith(":$DATA") ? stream.Substring(0, stream.Length - 6) : stream;
    foreach (var folder in folders) {
      if (name.StartsWith(folder + "\\")) return name.Substring(folder.Length + 1).Replace('\\', '/');
      if (name.StartsWith(folder + ":")) return "." + name.Substring(folder.Length);
    }
    return name;
  }

  class DiskWatch {
    public List<string> Folders;
    public long Ceiling, Writes, Step, NextLook; // NextLook: the count of bytes written past which the folders are counted
    public IntPtr Timer;
    public string Received; // the file that says how much the one that asked has read from the program

    const long Slack = 16L << 20; // what that one may have read and not yet put into the file, twice over

    long taken; // the most it has said; a read that meets a write of it can come out short, and then changes nothing

    // Asked only when what was said last is not enough, so that the file is seldom read, and so seldom in the writer's way.
    bool Within(long written) {
      if (written - taken <= Writes + Slack) return true;
      try { taken = Math.Max(taken, long.Parse(File.ReadAllText(Received), CultureInfo.InvariantCulture)); } catch (Exception) { }
      return written - taken <= Writes + Slack;
    }

    // Too much written in all, what went to the one that asked taken off. Before that ends the program it is held still
    // for a while, in which the other side catches up on what is in the pipes.
    bool TooMuch(IntPtr job, long written) {
      if (Received == null) return true; // nobody says what was read: the count stands as it is
      if (Within(written)) return false;
      var held = Suspend(job);
      for (int i = 0; i < 20; i++) {
        Thread.Sleep(50);
        if (Within(written)) { Resume(held); return false; }
      }
      return true;
    }

    // True when the program is to be ended. The folders can only have grown by what was written since they were counted, so
    // they are counted again only once that much has been written: a program that rewrites is counted, not stopped.
    public bool Over(IntPtr job) {
      long written = (long)Query<ACCOUNTING_AND_IO>(job, 8).Io.e;
      if (written > Writes && TooMuch(job, written)) { diskStop = "volume"; return true; }
      if (written <= NextLook) return false;
      var held = Suspend(job);
      bool over = false;
      try {
        written = (long)Query<ACCOUNTING_AND_IO>(job, 8).Io.e;
        NextLook = written + Step; // so that a count which fails is not made again at once
        long size = Holds(Folders);
        over = size > Ceiling;
        if (over) diskStop = "growth";
        else NextLook = written + Math.Max(size < 0 ? Step : Ceiling - size, Step);
        return over;
      } finally { if (!over) Resume(held); } // one that is over is ended as it stands
    }
  }

  static DiskWatch Watch(Dictionary<string, string> options, List<string> writable) {
    if (!options.ContainsKey("disk-ceiling")) return null;
    long holds = long.Parse(options["disk-holds"]), ceiling = long.Parse(options["disk-ceiling"]);
    long allowed = Math.Max(0, ceiling - holds);
    var watch = new DiskWatch { Folders = writable, Ceiling = ceiling, Writes = long.Parse(options["disk-writes"]), Step = Math.Max(4L << 20, allowed / 16), NextLook = allowed };
    options.TryGetValue("disk-received", out watch.Received);
    // A wait with a time-out ends only on the system's clock tick, some 15 ms apart; this timer keeps to its few milliseconds.
    watch.Timer = CreateWaitableTimerExW(IntPtr.Zero, IntPtr.Zero, 2 /* high resolution */, 0x1F0003);
    if (watch.Timer == IntPtr.Zero) watch.Timer = CreateWaitableTimerExW(IntPtr.Zero, IntPtr.Zero, 0, 0x1F0003);
    Check(watch.Timer != IntPtr.Zero, "disk watch: timer");
    long due = -30000; // 3 ms from now, then every 3 ms
    Check(SetWaitableTimer(watch.Timer, ref due, 3, IntPtr.Zero, IntPtr.Zero, false), "disk watch: timer");
    return watch;
  }

  // ---- looking at the program before it runs --------------------------------------------------------------------------

  struct Asked { public bool Low; public uint MemoryMb, Processes, CpuPercent, UiLimits; public IntPtr AppContainer; }

  static void Saw(bool ok, string name, string otherwise) {
    if (!ok) throw new Failure("check: " + otherwise);
    seen.Add(name);
  }

  // What was asked for is read back from the program and its job, while it is still suspended. Anything else: not started.
  static void Verify(IntPtr job, IntPtr process, Asked asked) {
    bool inJob;
    Check(IsProcessInJob(process, job, out inJob), "check: job");
    Saw(inJob, "in-job", "the program is not in the job");
    var limit = Query<EXTENDED_LIMIT>(job, 9);
    const uint wanted = 0x2000 /* kill on close */ | 0x200 /* job memory */ | 0x8 /* process count */;
    Saw((limit.Basic.LimitFlags & wanted) == wanted && (limit.Basic.LimitFlags & (0x800 | 0x1000) /* breakaway */) == 0 &&
      limit.Basic.ActiveProcessLimit == asked.Processes && (ulong)limit.JobMemoryLimit == (ulong)asked.MemoryMb * 1024 * 1024,
      "limits", "the job does not hold the limits asked for");
    if (asked.CpuPercent < 100) {
      var rate = Query<CPU_RATE>(job, 15);
      if ((rate.ControlFlags & 5) != 5 || rate.CpuRate != asked.CpuPercent * 100) throw new Failure("check: the job does not hold the limits asked for");
    }

    IntPtr token;
    Check(OpenProcessToken(process, 0x8 /* query */, out token), "read the program's token");
    integrity = LevelName(IntegrityOf(token));
    if (asked.Low) {
      uiLimits = Query<UI_RESTRICTIONS>(job, 4).Classes;
      if (uiLimits != asked.UiLimits) throw new Failure("check: the job does not hold the limits asked for");
      Saw(integrity == "low", "integrity", "the program's token is not at low integrity");
      var groups = TokenInfo(token, 2 /* groups */);
      for (int i = 0; i < Marshal.ReadInt32(groups); i++) {
        var sid = new SecurityIdentifier(Marshal.ReadIntPtr(groups, IntPtr.Size + i * 2 * IntPtr.Size)).Value;
        int attributes = Marshal.ReadInt32(groups, IntPtr.Size + i * 2 * IntPtr.Size + IntPtr.Size);
        if ((sid == "S-1-5-32-544" || sid == "S-1-5-114") && (attributes & 0x10 /* deny only */) == 0 && (attributes & 0x4 /* enabled */) != 0)
          throw new Failure("check: the program's token has administrator rights");
      }
      seen.Add("administrators");
      long traversal;
      Check(LookupPrivilegeValueW(null, "SeChangeNotifyPrivilege", out traversal), "check: privilege");
      var privileges = TokenInfo(token, 3 /* privileges */);
      for (int i = 0; i < Marshal.ReadInt32(privileges); i++)
        if (Marshal.ReadInt64(privileges, 4 + i * 12) != traversal) throw new Failure("check: the program's token still holds a privilege");
      seen.Add("privileges");
    }
    if (asked.AppContainer != IntPtr.Zero) {
      Saw(Marshal.ReadInt32(TokenInfo(token, 29 /* is appcontainer */)) != 0, "appcontainer", "the program is not inside an AppContainer");
      var actual = new SecurityIdentifier(Marshal.ReadIntPtr(TokenInfo(token, 31 /* appcontainer sid */))).Value;
      Saw(actual == new SecurityIdentifier(asked.AppContainer).Value, "identity", "the program runs under another sandbox identity");
      Saw(Marshal.ReadInt32(TokenInfo(token, 30 /* capabilities */)) == 0, "no-capabilities", "the program was given a capability");
      appContainer = actual;
    }
  }

  // A listener for a readiness trial. It is tried first: a program not reaching a port nobody can reach shows nothing.
  static TcpListener Listen() {
    var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    int port = ((IPEndPoint)listener.LocalEndpoint).Port;
    using (var own = new TcpClient()) {
      own.Connect(IPAddress.Loopback, port);
      listener.AcceptTcpClient().Close();
    }
    Environment.SetEnvironmentVariable("NEXUS_PROBE_PORT", port.ToString(CultureInfo.InvariantCulture));
    return listener;
  }

  // The raw text of the command line after the first argument that is exactly "--".
  static string Tail(string line) {
    int i = 0, n = line.Length;
    if (n > 0 && line[0] == '"') { i = line.IndexOf('"', 1); i = i < 0 ? n : i + 1; }
    while (i < n && line[i] != ' ' && line[i] != '\t') i++;
    while (true) {
      while (i < n && (line[i] == ' ' || line[i] == '\t')) i++;
      if (i >= n) return null;
      int start = i, slashes = 0;
      bool quoted = false;
      for (; i < n; i++) {
        char c = line[i];
        if (c == '\\') { slashes++; continue; }
        if (c == '"' && slashes % 2 == 0) quoted = !quoted;
        else if (!quoted && (c == ' ' || c == '\t')) break;
        slashes = 0;
      }
      if (i - start == 2 && line[start] == '-' && line[start + 1] == '-') {
        while (i < n && (line[i] == ' ' || line[i] == '\t')) i++;
        return i < n ? line.Substring(i) : null;
      }
    }
  }

  static int Run(Dictionary<string, string> options, HashSet<string> flagged, List<string> writable, List<string> granted, string command) {
    uint memoryMb = uint.Parse(options["memory-mb"]), cpuPercent = uint.Parse(options["cpu-percent"]), processes = uint.Parse(options["processes"]);
    long durationMs = long.Parse(options["duration-ms"]);
    bool low = options["token"] == "low";
    if (!low && options["token"] != "inherited") throw new Failure("there is no such token");

    var waits = new List<IntPtr>();
    IntPtr parent = OpenProcess(0x00100000 /* synchronize */, false, int.Parse(options["parent"]));
    Check(parent != IntPtr.Zero, "the process that asked for this is gone");

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    var std = new[] { GetStdHandle(-10), GetStdHandle(-11), GetStdHandle(-12) };
    var inherited = new List<IntPtr>();
    foreach (var h in std) {
      if (h == IntPtr.Zero || h == new IntPtr(-1) || inherited.Contains(h)) continue;
      SetHandleInformation(h, 1, 1);
      inherited.Add(h);
    }
    si.StartupInfo.dwFlags = 0x100; // use these standard handles
    si.StartupInfo.hStdInput = std[0]; si.StartupInfo.hStdOutput = std[1]; si.StartupInfo.hStdError = std[2];
    var passed = new List<IntPtr>();
    if (flagged.Contains("pass-handles")) si.StartupInfo.lpReserved2 = PipeBlock(inherited, passed, out si.StartupInfo.cbReserved2);

    bool boxed = options.ContainsKey("appcontainer");
    IntPtr sandbox = IntPtr.Zero;
    IntPtr size = IntPtr.Zero;
    int attributes = 1 + (boxed ? 1 : 0);
    InitializeProcThreadAttributeList(IntPtr.Zero, attributes, 0, ref size);
    si.lpAttributeList = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(si.lpAttributeList, attributes, 0, ref size), "attribute list");
    var handles = Marshal.AllocHGlobal(IntPtr.Size * Math.Max(1, inherited.Count));
    for (int i = 0; i < inherited.Count; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, inherited[i]);
    // Only the three standard handles cross into the program, and the pipes it was asked to pass on.
    Check(UpdateProcThreadAttribute(si.lpAttributeList, 0, (IntPtr)0x00020002, handles, (IntPtr)(IntPtr.Size * inherited.Count), IntPtr.Zero, IntPtr.Zero), "handle list");
    if (boxed) {
      // The identity is derived from the name. No profile is created here; without a registered one the start fails.
      if (DeriveAppContainerSidFromAppContainerName(options["appcontainer"], out sandbox) != 0) throw Fail("appcontainer identity");
      var capabilities = new SECURITY_CAPABILITIES { AppContainerSid = sandbox }; // no capabilities: none to the network
      Check(UpdateProcThreadAttribute(si.lpAttributeList, 0, (IntPtr)0x00020009, Struct(capabilities), (IntPtr)Marshal.SizeOf(capabilities), IntPtr.Zero, IntPtr.Zero), "appcontainer capabilities");
    }

    IntPtr token = IntPtr.Zero;
    if (low) {
      token = RestrictedToken();
      var folders = Descriptor("S:(ML;OICI;NW;;;LW)");
      var files = Descriptor("S:(ML;;NW;;;LW)");
      // A labelled folder may be rewritten by the program. It must hold neither the report nor this program: a low label
      // on this .exe would also start the next helper at low integrity.
      var mine = new[] { Path.GetFullPath(reportPath), Process.GetCurrentProcess().MainModule.FileName };
      foreach (var root in writable)
        foreach (var path in mine)
          if (path.StartsWith(Path.GetFullPath(root).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
            throw new Failure("label: " + root + " holds NEXUS's own files");
      foreach (var root in writable) Label(root, folders, files, true);
    }
    // What a sandbox is granted to write is not labelled, so it is not among the writable folders; it is watched all the same.
    var watched = new List<string>(writable);
    watched.AddRange(granted);
    var watch = Watch(options, watched);

    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    Check(job != IntPtr.Zero, "job");
    var limit = new EXTENDED_LIMIT();
    // End everything when the last handle closes; job-wide memory; process count; no crash dialog. No breakaway.
    limit.Basic.LimitFlags = 0x2000 | 0x200 | 0x8 | 0x400;
    limit.Basic.ActiveProcessLimit = processes;
    limit.JobMemoryLimit = (UIntPtr)((ulong)memoryMb * 1024 * 1024);
    Check(SetInformationJobObject(job, 9, Struct(limit), Marshal.SizeOf(limit)), "job limits");
    if (cpuPercent < 100) {
      var rate = new CPU_RATE { ControlFlags = 0x1 | 0x4 /* enabled, hard cap */, CpuRate = cpuPercent * 100 };
      Check(SetInformationJobObject(job, 15, Struct(rate), Marshal.SizeOf(rate)), "processor cap");
    }
    IntPtr port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
    Check(port != IntPtr.Zero, "completion port");
    var association = new COMPLETION_PORT { Key = job, Port = port };
    Check(SetInformationJobObject(job, 7, Struct(association), Marshal.SizeOf(association)), "job notifications");

    var listener = flagged.Contains("trial") ? Listen() : null;
    PROCESS_INFORMATION pi;
    var line = new StringBuilder(command);
    const uint flags = 0x00080000 /* extended start-up information */ | 0x4 /* suspended */;
    var cwd = options["cwd"];
    if (low) Check(CreateProcessAsUserW(token, null, line, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi), "start with the restricted token");
    else Check(CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi), boxed ? "start inside the appcontainer" : "start");
    foreach (var h in passed) CloseHandle(h); // the program has its own: when it goes, the other end sees it

    try {
      // An agent program's job (the restricted token) takes the user-interface limits; the browser's, under NEXUS's own
      // token, does not. Windows puts no program that is in a job already into one that has them, as when NEXUS was itself
      // started inside a job: the program then runs without them, and the report says so.
      bool outer;
      Check(IsProcessInJob(pi.hProcess, IntPtr.Zero, out outer), "job");
      uint ui = low && !outer ? AllUiLimits : 0;
      if (ui != 0) Check(SetInformationJobObject(job, 4, Struct(new UI_RESTRICTIONS { Classes = ui }), 4), "user-interface limits");
      Check(AssignProcessToJobObject(job, pi.hProcess), "put into the job");
      var asked = new Asked { Low = low, MemoryMb = memoryMb, Processes = processes, CpuPercent = cpuPercent, UiLimits = ui, AppContainer = sandbox };
      Verify(job, pi.hProcess, asked);
      childPid = pi.dwProcessId;
      state = "running";
      WriteReport(); // NEXUS learns the program's id before the program has run a single instruction
    } catch {
      TerminateProcess(pi.hProcess, NotStarted);
      throw;
    }
    ResumeThread(pi.hThread);

    var clock = Stopwatch.StartNew();
    long reported = 0;
    var both = watch == null ? new[] { pi.hProcess, parent } : new[] { pi.hProcess, parent, watch.Timer };
    long measured = -50;
    while (true) {
      uint ended = WaitForMultipleObjects((uint)both.Length, both, false, 50);
      if (clock.ElapsedMilliseconds - measured >= 50) { measured = clock.ElapsedMilliseconds; Measure(job, port); }
      if (ended == 0) break;
      if (ended == 1) { endedBy = "parent"; break; }
      if (ended != 258 /* still waiting */ && !(watch != null && ended == 2 /* the timer */)) { endedBy = "helper"; break; }
      // A watch that fails ends nothing: NEXUS looks at the folders too, and its look decides.
      bool over = false;
      if (watch != null) try { over = watch.Over(job); } catch (Exception) { }
      if (over) { endedBy = "disk"; break; }
      if (durationMs > 0 && clock.ElapsedMilliseconds >= durationMs) { endedBy = "duration"; break; }
      if (clock.ElapsedMilliseconds - reported >= 250) { reported = clock.ElapsedMilliseconds; WriteReport(); }
    }
    if (endedBy != null) { TerminateJobObject(job, 1); WaitForSingleObject(pi.hProcess, 5000); }
    uint code;
    Check(GetExitCodeProcess(pi.hProcess, out code), "exit code");
    Measure(job, port);
    TerminateJobObject(job, 1); // whatever the program left running ends with it
    if (listener != null) { loopbackReached = listener.Pending(); listener.Stop(); }
    if (watch != null) try { Settle(watch); } catch (Exception) { } // NEXUS's own look still decides
    if (endedBy == null && diskStop != null) endedBy = "disk";
    if (endedBy == null && code != 0) endedBy = hits.Contains("memory") ? "memory" : hits.Contains("processes") ? "processes" : null;
    state = "exited";
    WriteReport();
    return unchecked((int)code);
  }

  static int Main(string[] args) {
    var options = new Dictionary<string, string>();
    var writable = new List<string>();
    var unlabel = new List<string>();
    var reads = new List<string>();
    var writes = new List<string>();
    var flagged = new HashSet<string>();
    bool probe = false;
    try {
      for (int i = 0; i < args.Length && args[i] != "--"; i++) {
        if (args[i] == "--probe") { probe = true; continue; }
        if (args[i] == "--pass-handles") { flagged.Add("pass-handles"); continue; }
        if (args[i] == "--trial") { flagged.Add("trial"); continue; }
        if (!args[i].StartsWith("--") || i + 1 >= args.Length) throw new Failure("unknown argument " + args[i]);
        var name = args[i].Substring(2);
        var value = args[++i];
        if (name == "writable") writable.Add(value);
        else if (name == "grant-read") reads.Add(value);
        else if (name == "grant-write") writes.Add(value);
        else if (name == "unlabel") unlabel.Add(value);
        else options[name] = value;
      }
      options.TryGetValue("report", out reportPath);

      if (options.ContainsKey("sandbox")) {
        bool handled = false;
        int exit = -1; // stays so when the program is to be started in the sandbox just made
        Sandbox(options, flagged, reads, writes, ref handled, ref exit);
        if (!handled) throw new Failure("this helper makes no sandbox");
        if (exit >= 0) return exit;
      }
      if (unlabel.Count > 0) {
        var none = Descriptor("S:");
        var named = new List<string>();
        foreach (var root in unlabel) if (GetFileAttributesW(Long(root)) != 0xFFFFFFFF) Label(root, none, none, false, named);
        if (named.Count > 0) Console.Out.WriteLine("{\"count\":" + named.Count + ",\"names\":" + Texts(named.GetRange(0, Math.Min(10, named.Count))) + "}");
        return 0;
      }
      if (probe) {
        IntPtr token;
        Check(OpenProcessToken(GetCurrentProcess(), 0x8, out token), "token: open");
        bool elevated = Marshal.ReadInt32(TokenInfo(token, 20)) != 0;
        File.WriteAllText(reportPath, "{\"elevated\":" + (elevated ? "true" : "false") + ",\"integrity\":" + Text(LevelName(IntegrityOf(token))) + "}");
        return 0;
      }
      var command = Tail(Environment.CommandLine);
      if (command == null) throw new Failure("there is no command to run");
      return Run(options, flagged, writable, writes, command);
    } catch (Exception e) {
      error = e.Message;
      state = "exited";
      WriteReport();
      Console.Error.WriteLine("nexus job host: " + e.Message);
      return NotStarted;
    }
  }
}
