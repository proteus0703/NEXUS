/**
 * Pictures of the desktop icon and its messages: node tools/guide-desktop-shots.ts <folder for the pictures>
 * The published guide describes these in words and holds none of them: they show Windows' own artwork.
 * Makes a copy of NEXUS in a temporary folder, installs the shortcuts into folders there (not onto your desktop), and takes the
 * pictures of those windows alone: the two shortcut folders without their address bar or side panel, and two messages. The
 * windows appear on the screen while it runs. Windows only; it opens no browser and calls no model.
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { openOwnerAuth } from "../src/auth/service.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(REPO, "docs", "user-guide", "images"));
const base = mkdtempSync(join(tmpdir(), "nexus-shots-"));
const copy = join(base, "NEXUS");
const env = { ...process.env, NEXUS_RUNTIME_DIR: process.env.NEXUS_RUNTIME_DIR ?? join(REPO, "..", "runtime") };
const exe = join(copy, "var", "desktop", "NEXUS.exe");

const CAPTURE = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int what, out RECT r, int size);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
}
"@
[void][W]::SetProcessDPIAware()
function Take-Window($h) {
  $r = New-Object W+RECT; [void][W]::GetWindowRect($h, [ref]$r)
  $b = New-Object Drawing.Bitmap ($r.R - $r.L), ($r.B - $r.T)
  $g = [Drawing.Graphics]::FromImage($b); $dc = $g.GetHdc()
  [void][W]::PrintWindow($h, $dc, 2)
  $g.ReleaseHdc($dc); $g.Dispose()
  # The window as it is seen, without the invisible border around it.
  $seen = New-Object W+RECT; [void][W]::DwmGetWindowAttribute($h, 9, [ref]$seen, 16)
  $b = $b.Clone((New-Object Drawing.Rectangle ($seen.L - $r.L), ($seen.T - $r.T), ($seen.R - $seen.L), ($seen.B - $seen.T)), $b.PixelFormat)
  return @{ image = $b; left = $seen.L; top = $seen.T }
}
# Numbered marks in the guide's colour: a frame around the part, its number at the left.
function Add-Marks($image, $marks) {
  $margin = 44
  $b = New-Object Drawing.Bitmap ($image.Width + 2 * $margin), ($image.Height + 2 * $margin)
  $g = [Drawing.Graphics]::FromImage($b); $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.Clear([Drawing.Color]::FromArgb(255, 37, 42, 54))
  $g.DrawImage($image, $margin, $margin, $image.Width, $image.Height)
  $amber = [Drawing.Color]::FromArgb(255, 255, 176, 32)
  $pen = New-Object Drawing.Pen $amber, 3
  $font = New-Object Drawing.Font 'Segoe UI', 16, ([Drawing.FontStyle]::Bold), ([Drawing.GraphicsUnit]::Pixel)
  $middle = New-Object Drawing.StringFormat; $middle.Alignment = 'Center'; $middle.LineAlignment = 'Center'
  $n = 0
  foreach ($m in $marks) {
    $n++
    $x = $m[0] + $margin; $y = $m[1] + $margin
    $g.DrawRectangle($pen, $x, $y, $m[2], $m[3])
    $cx = [Math]::Max(4, $x - 34); $cy = $y + [int]($m[3] / 2) - 13
    $g.FillEllipse((New-Object Drawing.SolidBrush $amber), $cx, $cy, 26, 26)
    $g.DrawString("$n", $font, [Drawing.Brushes]::Black, (New-Object Drawing.RectangleF $cx, $cy, 26, 27), $middle)
  }
  $g.Dispose()
  return $b
}
function Find-In($h, $name, $root) {
  if (-not $root) { $root = [System.Windows.Automation.AutomationElement]::FromHandle($h) }
  $cond = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::NameProperty), $name
  return $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
}

if ($env:SHOT_FOLDER) {
  $shell = New-Object -ComObject Shell.Application
  Start-Process explorer.exe -ArgumentList ('"' + $env:SHOT_FOLDER + '"')
  $w = $null
  for ($i = 0; $i -lt 50 -and -not $w; $i++) { Start-Sleep -Milliseconds 200; $w = @($shell.Windows()) | Where-Object { $_.Document.Folder.Self.Path -eq $env:SHOT_FOLDER } | Select-Object -First 1 }
  if (-not $w) { throw 'the folder window did not appear' }
  try {
    $w.Width = 900; $w.Height = 600
    $w.Document.CurrentViewMode = 1; $w.Document.IconSize = 64
    Start-Sleep -Milliseconds 2500
    $h = [IntPtr]$w.HWND
    $shot = Take-Window $h
    # Looked for inside the list alone: the window itself may be called by the same name.
    $list = Find-In $h 'Items View'
    $view = $list.Current.BoundingRectangle
    $items = foreach ($name in $env:SHOT_ITEMS -split '\|') { (Find-In $h $name $list).Current.BoundingRectangle }
    $width = [int](($items | ForEach-Object { $_.Right } | Measure-Object -Maximum).Maximum - $view.Left) + 20
    $height = [int](($items | ForEach-Object { $_.Bottom } | Measure-Object -Maximum).Maximum - $view.Top) + 30
    $width = [Math]::Min($width, [int]$view.Width); $height = [Math]::Min($height, [int]$view.Height)
    if ($width -le 0 -or $height -le 0) { throw "the items are not where expected: view $view; items $($items -join ' / ')" }
    $crop = $shot.image.Clone((New-Object Drawing.Rectangle ([int]$view.Left - $shot.left), ([int]$view.Top - $shot.top), $width, $height), $shot.image.PixelFormat)
    $marks = @($items | ForEach-Object { ,@([int]($_.Left - $view.Left), [int]($_.Top - $view.Top), [int]$_.Width, [int]$_.Height) })
    (Add-Marks $crop $marks).Save($env:SHOT_OUT)
  } finally { $w.Quit() }
} else {
  $p = $null
  for ($i = 0; $i -lt 100; $i++) { Start-Sleep -Milliseconds 200; $p = Get-Process -Id ([int]$env:SHOT_PID); if ($p.MainWindowHandle -ne 0) { break } }
  Start-Sleep -Milliseconds 700
  $p.Refresh(); $h = $p.MainWindowHandle
  if ($h -eq 0) { throw 'the message did not appear' }
  $shot = Take-Window $h
  $ok = (Find-In $h 'OK').Current.BoundingRectangle
  (Add-Marks $shot.image @(,@([int]($ok.Left - $shot.left), [int]($ok.Top - $shot.top), [int]$ok.Width, [int]$ok.Height))).Save($env:SHOT_OUT)
  [void][W]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)
}
`;

const script = join(base, "capture.ps1");
const node = (...args: string[]): string => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: copy, env, encoding: "utf8" });
const capture = (shot: Record<string, string>): void => {
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { env: { ...env, ...shot }, stdio: "inherit" });
};
/** The program as a double click runs it, and the picture of what it says. */
async function message(name: string, args: string[]): Promise<void> {
  const shown = spawn(exe, args, { cwd: copy, env, stdio: "ignore" });
  const ended = new Promise((done) => shown.once("exit", done));
  try { capture({ SHOT_PID: String(shown.pid), SHOT_OUT: join(out, name) }); }
  finally { if (shown.exitCode === null) setTimeout(() => shown.kill(), 3000).unref(); }
  await ended;
}

try {
  writeFileSync(script, CAPTURE);
  mkdirSync(out, { recursive: true });
  for (const part of ["src", "ui", "tools", "native", "assets", "package.json"]) cpSync(join(REPO, part), join(copy, part), { recursive: true });
  const desktop = join(base, "Desktop"), menu = join(base, "Programs");
  const install = (...args: string[]) => node("tools/desktop-install.ts", ...args, "--desktop-dir", desktop, "--start-menu-dir", menu);
  install("--port", "0", "--no-browser");
  capture({ SHOT_FOLDER: desktop, SHOT_ITEMS: "NEXUS", SHOT_OUT: join(out, "desktop-shortcut.png") });
  capture({ SHOT_FOLDER: join(menu, "NEXUS"), SHOT_ITEMS: "NEXUS|Stop NEXUS", SHOT_OUT: join(out, "desktop-start-menu.png") });
  // The icon serves only a NEXUS with an owner: a throwaway one, in the copy.
  mkdirSync(join(copy, "var", "operational"), { recursive: true });
  const auth = openOwnerAuth({ dir: join(copy, "var", "operational") });
  try { await auth.register(randomBytes(12).toString("hex")); } finally { auth.close(); }
  node("tools/desktop.ts");
  await message("desktop-stopped.png", ["--stop"]);
  const other = createServer();
  await new Promise<void>((done) => other.listen(4799, "127.0.0.1", done));
  install("--port", "4799", "--no-browser");
  await message("desktop-port-in-use.png", []);
  other.close();
} finally {
  try { node("tools/desktop.ts", "--stop"); } catch { /* it was not started */ }
  rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
