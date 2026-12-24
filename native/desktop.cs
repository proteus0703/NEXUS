// NEXUS's desktop icon. Built by tools/desktop-install.ts into var\desktop with the C# compiler that ships with .NET
// Framework (C# 5 only). It has no window of its own: it runs tools\desktop.ts with no console and shows what that says.
//
//   NEXUS.exe [--stop] [--quiet]     --quiet: no message box; the text goes to standard output (for tests)
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

static class Desktop {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  [STAThread]
  static int Main(string[] args) {
    SetProcessDPIAware(); // the message is drawn at the screen's own resolution, not stretched
    Application.EnableVisualStyles();
    bool quiet = Array.IndexOf(args, "--quiet") >= 0;
    bool stop = Array.IndexOf(args, "--stop") >= 0;
    int code = 1;
    string said;
    try {
      var here = Path.GetDirectoryName(Application.ExecutablePath);
      var script = Path.GetFullPath(Path.Combine(here, @"..\..\tools\desktop.ts"));
      var node = File.ReadAllText(Path.Combine(here, "node.txt"), Encoding.UTF8).Trim();
      if (!File.Exists(node)) said = "Node.js is no longer where it was when the shortcut was made. Install Node.js, then run npm run desktop:install again in the NEXUS folder.";
      else if (!File.Exists(script)) said = "The NEXUS folder is incomplete or was moved. Run npm run desktop:install again from the folder NEXUS is in now.";
      else {
        var start = new ProcessStartInfo(node, "--disable-warning=ExperimentalWarning \"" + script + "\"" + (stop ? " --stop" : ""));
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.StandardOutputEncoding = Encoding.UTF8;
        start.StandardErrorEncoding = Encoding.UTF8;
        using (var process = Process.Start(start)) {
          var errors = new StringBuilder();
          process.ErrorDataReceived += (s, e) => { if (e.Data != null) errors.AppendLine(e.Data); };
          process.BeginErrorReadLine();
          var output = process.StandardOutput.ReadToEnd();
          process.WaitForExit();
          code = process.ExitCode;
          said = (output.Trim() + (code != 0 && output.Trim().Length == 0 ? errors.ToString() : "")).Trim();
        }
      }
    } catch (Exception e) {
      said = "NEXUS could not be opened: " + e.Message + " Run npm run desktop:install again in the NEXUS folder.";
    }
    if (said.Length > 0) {
      if (quiet) Console.Out.WriteLine(said);
      else MessageBox.Show(said, "NEXUS", MessageBoxButtons.OK, code == 0 ? MessageBoxIcon.Information : MessageBoxIcon.Error);
    }
    return code;
  }
}
