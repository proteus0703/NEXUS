// NEXUS launcher (NEXUS-08). Starts ONE program without the administrator rights of the process that asked, and waits for
// it. Built on demand by tools/launch.ts with the C# compiler that ships with .NET Framework (C# 5 only).
//
//   nexus-launch [--stop-line <text>] -- <command line>
//
// The program gets a restricted copy of this process's own token: the administrator groups usable only to refuse, every
// privilege but traversal removed, medium integrity, what it creates owned by the user, and a default access list naming
// the user, SYSTEM and this logon. A restricted copy of one's own token needs no privilege to start a process with. No
// account, service, task, setting or permission of the computer is made or changed. It is still the same user account.
//
// The program is given no console: a program sharing an administrator's console could type into it. Its output comes back
// through pipes and is written on here. Ctrl+C, Ctrl+Break and the window closing are passed on as the stop line on its
// standard input, or, without --stop-line, end it. It runs in a job that ends it with this launcher; the processes it
// starts leave that job at once, so that NEXUS's own jobs for them work as before.
//
// Exit code: the program's. 97: nothing was started, or it did not hold what was asked for and was ended.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

static class Launch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

  delegate bool ConsoleHandler(uint type);

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, [In] SID_AND_ATTRIBUTES[] disable, uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int cls, IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int got);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr acl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES attributes, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleMode(IntPtr h, out uint mode);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WriteConsoleW(IntPtr h, char[] text, uint count, out uint written, IntPtr reserved);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(IntPtr h, byte[] buffer, uint count, out uint read, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr h, byte[] buffer, uint count, out uint written, IntPtr overlapped);

  const int NotStarted = 97;

  static void Check(bool ok, string what) {
    if (!ok) throw new InvalidOperationException(what + " (Windows error " + Marshal.GetLastWin32Error() + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message + ")");
  }

  static IntPtr Struct(object value) {
    var pointer = Marshal.AllocHGlobal(Marshal.SizeOf(value));
    Marshal.StructureToPtr(value, pointer, false);
    return pointer;
  }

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

  struct Group { public string Sid; public uint Attributes; }

  static List<Group> Groups(IntPtr token) {
    var info = TokenInfo(token, 2 /* groups */);
    var found = new List<Group>();
    for (int i = 0; i < Marshal.ReadInt32(info); i++) {
      int at = IntPtr.Size + i * 2 * IntPtr.Size;
      found.Add(new Group { Sid = new SecurityIdentifier(Marshal.ReadIntPtr(info, at)).Value, Attributes = (uint)Marshal.ReadInt32(info, at + IntPtr.Size) });
    }
    return found;
  }

  static uint IntegrityOf(IntPtr token) {
    var sid = new SecurityIdentifier(Marshal.ReadIntPtr(TokenInfo(token, 25))).Value;
    return uint.Parse(sid.Substring(sid.LastIndexOf('-') + 1), CultureInfo.InvariantCulture);
  }

  // Built-in groups that carry an administrator's reach, or part of it, and the domain's administrator groups.
  static bool Privileged(string sid) {
    if (sid == "S-1-5-114") return true; // local account and member of Administrators
    if (sid.StartsWith("S-1-5-32-", StringComparison.Ordinal)) {
      switch (sid.Substring(9)) {
        case "544": case "547": case "548": case "549": case "550": case "551": case "552": case "556": case "569": case "578": case "580": case "583": return true;
        default: return false;
      }
    }
    return sid.StartsWith("S-1-5-21-", StringComparison.Ordinal) && (sid.EndsWith("-512") || sid.EndsWith("-518") || sid.EndsWith("-519"));
  }

  static IntPtr RestrictedToken() {
    IntPtr own, token;
    Check(OpenProcessToken(GetCurrentProcess(), 0xF01FF, out own), "token: open");
    var groups = Groups(own);
    var disable = new List<SID_AND_ATTRIBUTES>();
    foreach (var group in groups) if (Privileged(group.Sid)) disable.Add(new SID_AND_ATTRIBUTES { Sid = SidPointer(group.Sid) });
    Check(CreateRestrictedToken(own, 1 /* DISABLE_MAX_PRIVILEGE */, (uint)disable.Count, disable.ToArray(), 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "token: restrict");

    // An elevated token can make Administrators the owner of what it creates, which the restricted copy may not use.
    var user = new SecurityIdentifier(Marshal.ReadIntPtr(TokenInfo(token, 1))).Value;
    var owner = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(owner, SidPointer(user));
    Check(SetTokenInformation(token, 4 /* owner */, owner, IntPtr.Size), "token: owner");

    var access = "D:(A;;GA;;;" + user + ")(A;;GA;;;SY)";
    foreach (var group in groups) if ((group.Attributes & 0xC0000000) == 0xC0000000 /* logon */) access += "(A;;GRGX;;;" + group.Sid + ")";
    IntPtr descriptor, acl;
    bool present, defaulted;
    Check(ConvertStringSecurityDescriptorToSecurityDescriptorW(access, 1, out descriptor, IntPtr.Zero), "token: default access");
    Check(GetSecurityDescriptorDacl(descriptor, out present, out acl, out defaulted), "token: default access");
    var dacl = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(dacl, acl);
    Check(SetTokenInformation(token, 6 /* default DACL */, dacl, IntPtr.Size), "token: default access");

    if (IntegrityOf(token) > 0x2000) {
      var label = new SID_AND_ATTRIBUTES { Sid = SidPointer("S-1-16-8192"), Attributes = 0x20 /* integrity */ };
      Check(SetTokenInformation(token, 25, Struct(label), Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)) + 12), "token: medium integrity");
    }
    return token;
  }

  // What was asked for is read back from the program before it has run.
  static void Verify(IntPtr process) {
    IntPtr token;
    Check(OpenProcessToken(process, 0x8 /* query */, out token), "read the program's token");
    if (IntegrityOf(token) > 0x2000) throw new InvalidOperationException("the program's integrity level is not medium or lower");
    foreach (var group in Groups(token))
      if (Privileged(group.Sid) && (group.Attributes & 0x10 /* deny only */) == 0 && (group.Attributes & 0x4 /* enabled */) != 0)
        throw new InvalidOperationException("the program's token still has an administrator group");
    long traversal;
    Check(LookupPrivilegeValueW(null, "SeChangeNotifyPrivilege", out traversal), "privilege");
    var privileges = TokenInfo(token, 3 /* privileges */);
    for (int i = 0; i < Marshal.ReadInt32(privileges); i++)
      if (Marshal.ReadInt64(privileges, 4 + i * 12) != traversal) throw new InvalidOperationException("the program's token still holds a privilege");
    CloseHandle(token);
  }

  static void Pipe(out IntPtr read, out IntPtr write, bool programReads) {
    var inherit = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
    Check(CreatePipe(out read, out write, ref inherit, 65536), "pipe");
    Check(SetHandleInformation(programReads ? write : read, 1 /* inherit */, 0), "pipe");
  }

  // The program writes UTF-8. A console is written to in its own characters; anything else gets the bytes.
  static Thread Pump(IntPtr from, int standard) {
    var thread = new Thread(() => {
      var to = GetStdHandle(standard);
      uint mode;
      bool console = GetConsoleMode(to, out mode);
      var decoder = new UTF8Encoding(false).GetDecoder();
      var buffer = new byte[65536];
      var chars = new char[65536 + 2];
      uint read, written;
      while (ReadFile(from, buffer, (uint)buffer.Length, out read, IntPtr.Zero) && read > 0) {
        if (console) {
          int count = decoder.GetChars(buffer, 0, (int)read, chars, 0);
          for (int at = 0; at < count; at += 8000) {
            var part = new char[Math.Min(8000, count - at)];
            Array.Copy(chars, at, part, 0, part.Length);
            WriteConsoleW(to, part, (uint)part.Length, out written, IntPtr.Zero);
          }
        } else {
          for (int at = 0; at < read;) {
            var part = new byte[read - at];
            Array.Copy(buffer, at, part, 0, part.Length);
            if (!WriteFile(to, part, (uint)part.Length, out written, IntPtr.Zero) || written == 0) break; // nobody reads on
            at += (int)written;
          }
        }
      }
    });
    thread.IsBackground = true;
    thread.Start();
    return thread;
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

  static ConsoleHandler handler; // kept: Windows calls it for as long as the launcher runs

  static int Run(string stopLine, string command) {
    var token = RestrictedToken();
    IntPtr inputRead, inputWrite, outputRead, outputWrite, errorRead, errorWrite;
    Pipe(out inputRead, out inputWrite, true);
    Pipe(out outputRead, out outputWrite, false);
    Pipe(out errorRead, out errorWrite, false);

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    si.StartupInfo.dwFlags = 0x100; // use these standard handles
    si.StartupInfo.hStdInput = inputRead; si.StartupInfo.hStdOutput = outputWrite; si.StartupInfo.hStdError = errorWrite;
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    si.lpAttributeList = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, ref size), "attribute list");
    var handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
    var crossing = new[] { inputRead, outputWrite, errorWrite };
    for (int i = 0; i < crossing.Length; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, crossing[i]);
    // Only these three handles cross into the program.
    Check(UpdateProcThreadAttribute(si.lpAttributeList, 0, (IntPtr)0x00020002, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero), "handle list");

    var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    Check(job != IntPtr.Zero, "job");
    var limit = new EXTENDED_LIMIT();
    limit.Basic.LimitFlags = 0x2000 /* ends with this launcher */ | 0x1000 /* what the program starts is not in it */;
    Check(SetInformationJobObject(job, 9, Struct(limit), Marshal.SizeOf(limit)), "job limits");

    PROCESS_INFORMATION pi;
    const uint flags = 0x08000000 /* no console */ | 0x00080000 /* extended start-up information */ | 0x4 /* suspended */;
    Check(CreateProcessAsUserW(token, null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref si, out pi), "start without administrator rights");
    try {
      Check(AssignProcessToJobObject(job, pi.hProcess), "put into the job");
      Verify(pi.hProcess);
    } catch {
      TerminateProcess(pi.hProcess, NotStarted);
      throw;
    }
    CloseHandle(inputRead); CloseHandle(outputWrite); CloseHandle(errorWrite);
    if (stopLine == null) CloseHandle(inputWrite); // the program reads nothing

    var gate = new object();
    handler = type => {
      if (stopLine != null) {
        lock (gate) {
          var bytes = new UTF8Encoding(false).GetBytes(stopLine + "\n");
          uint written;
          WriteFile(inputWrite, bytes, (uint)bytes.Length, out written, IntPtr.Zero);
        }
        // The window closing, logging off and shutting down end this process when the handler returns.
        if (type >= 2) WaitForSingleObject(pi.hProcess, 4500);
      } else TerminateJobObject(job, 0xC000013A /* ended by Ctrl+C */);
      return true;
    };
    SetConsoleCtrlHandler(IntPtr.Zero, false); // Ctrl+C is taken, even if whoever started this had switched it off
    Check(SetConsoleCtrlHandler(handler, true), "console handler");

    var out1 = Pump(outputRead, -11);
    var out2 = Pump(errorRead, -12);
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    Check(GetExitCodeProcess(pi.hProcess, out code), "exit code");
    // What the program said last is still on its way. A process it left behind could hold a pipe open: not for ever.
    out1.Join(5000);
    out2.Join(5000);
    return unchecked((int)code);
  }

  static int Main(string[] args) {
    try {
      string stopLine = null;
      for (int i = 0; i < args.Length && args[i] != "--"; i++) {
        if (args[i] == "--stop-line" && i + 1 < args.Length) stopLine = args[++i];
        else throw new InvalidOperationException("unknown argument " + args[i]);
      }
      var command = Tail(Environment.CommandLine);
      if (command == null) throw new InvalidOperationException("there is no command to run");
      return Run(stopLine, command);
    } catch (Exception e) {
      Console.Error.WriteLine("nexus launcher: nothing was started: " + e.Message);
      return NotStarted;
    }
  }
}
