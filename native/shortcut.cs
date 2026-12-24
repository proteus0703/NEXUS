// Makes and reads Windows shortcuts for tools/desktop-install.ts, with the Unicode interface of the shell: the script host's
// own shortcut object loses letters that are not in the system's ANSI code page. C# 5 only.
//
//   shortcut make <link> <target> <arguments> <working folder> <description>
//   shortcut target <link>          prints what the shortcut points at
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

[ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink {}

// The methods are in the order of the interface; those not used are only placeholders.
[ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
interface IShellLinkW {
  void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr found, uint flags);
  void GetIDList(out IntPtr list);
  void SetIDList(IntPtr list);
  void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int length);
  void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
  void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length);
  void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
  void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int length);
  void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string text);
  void GetHotkey(out short key);
  void SetHotkey(short key);
  void GetShowCmd(out int show);
  void SetShowCmd(int show);
  void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, out int index);
  void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
  void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
  void Resolve(IntPtr window, uint flags);
  void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
}

static class Shortcut {
  [STAThread]
  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      var link = (IShellLinkW)new ShellLink();
      if (args.Length == 6 && args[0] == "make") {
        link.SetPath(args[2]);
        link.SetArguments(args[3]);
        link.SetWorkingDirectory(args[4]);
        link.SetDescription(args[5]);
        link.SetIconLocation(args[2], 0);
        ((IPersistFile)link).Save(args[1], true);
        return 0;
      }
      if (args.Length == 2 && args[0] == "target") {
        ((IPersistFile)link).Load(args[1], 0);
        var target = new StringBuilder(1024);
        link.GetPath(target, target.Capacity, IntPtr.Zero, 4);
        Console.Write(target.ToString());
        return 0;
      }
      Console.Error.WriteLine("usage: shortcut make <link> <target> <arguments> <folder> <description> | target <link>");
      return 2;
    } catch (Exception e) {
      Console.Error.WriteLine(e.Message);
      return 1;
    }
  }
}
