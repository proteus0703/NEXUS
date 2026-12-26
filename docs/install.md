# Install

There is no installer. NEXUS runs from its folder. The short, numbered form of these steps is in the
[user guide](user-guide/01-getting-started.md#install-step-by-step).

## From a release archive

1. Download `NEXUS-v<version>-windows.zip` and `NEXUS-v<version>-windows.zip.sha256` from the release.
2. Run `certutil -hashfile NEXUS-v<version>-windows.zip SHA256` and compare it with the value in the second file. A match
   shows the archive is the one published, not who published it: the files are not signed.
3. Unpack it inside your user profile. It makes one folder, `NEXUS-v<version>`.
4. Follow [Get it running](#get-it-running). The `runtime` folder goes beside `NEXUS-v<version>`, not inside it.

A later release is a new folder: see [A different version of NEXUS](#a-different-version-of-nexus-and-going-back) before you
move your records into it.

## Supported environments

| Environment | State |
|---|---|
| Windows 11, x64 | Developed and tested here only |
| Other Windows versions | Untested |
| Linux, macOS | Untested |
| Node.js 24.24.0 | Required. On Windows x64 it is NEXUS's own copy, below |
| An earlier release | Refused: what holds agent programs in is weaker there |
| Newer than 24 | Not checked |

## Requirements

| Needed | For | Notes |
|---|---|---|
| Windows | Everything below | Developed and tested on Windows 11 only. Other systems are untested |
| npm, with a Node.js 24 | Running the npm scripts | The scripts start a launcher that changes to NEXUS's own Node.js |
| NEXUS's own copy of Node.js 24.24.0 | Everything, on Windows x64 | Earlier releases have known weaknesses in the permission model NEXUS relies on. Installing it is below |
| git | History in workspaces | Optional. Without it the history is missing |
| A provider: Claude Code or Codex as the native program, signed in by you, or Ollama with a model | Any real work | [providers.md](providers.md#installing-the-vendors-program-for-standard-mode). NEXUS installs none |
| The C# compiler of the .NET Framework that comes with Windows | Local execution, and starting without administrator rights | NEXUS builds its job-object helper and its launcher with it. Without them no script, test, server or browser of a run is started, and no product start happens, on Windows |
| A browser set up for NEXUS | Completing an assignment with the example application | See below. Without it the implementation step waits and is not started. The stand-in provider needs none |
| The two development packages | The type check only | `npm ci` downloads them from the npm registry |

## Put it somewhere only you can write

NEXUS keeps its records and its workspaces inside its own folder. A folder created at the top of a drive other than the
system drive can be writable by every signed-in account on the computer through inherited permissions. Put the folder
inside your user profile, or check its permissions; the same goes for a `runtime` folder beside it (below). NEXUS says at
start-up and in the setup guide when it sees that other accounts can change its files.

Do not run NEXUS "as administrator". Its npm scripts take administrator rights away, as below; it warns at start-up when
it has them all the same, because git, the browser and some agent programs would have them too.

## NEXUS's own copy of Node.js

The npm scripts start NEXUS through `tools/launch.ts`. If a folder `runtime` beside NEXUS's folder (or the folder named,
by its full path, in `NEXUS_RUNTIME_DIR`) holds the release pinned in `tools/runtime-pin.ts`, NEXUS, the programs it
starts, its tests and the type check run on it. It is used only if its `node.exe` has the pinned SHA-256. It is on no
`PATH` and changes nothing of an installed Node.js. npm itself, the launcher for the moment it takes to start the other,
and commands you run directly with `node` (the tools under `tools/`) use the installed one. On Windows x64 this copy is
required: without it NEXUS does not start, and it never changes to another Node.js by itself. NEXUS downloads no Node.js:
you put it there.

To install it, with the release the pin names (`<v>`, 24.24.0 at present):

1. From <https://nodejs.org/dist/v<v>/> take `node-v<v>-win-x64.zip`, `SHASUMS256.txt` and `SHASUMS256.txt.sig`.
2. Check the signature of the list with the release keys of <https://github.com/nodejs/release-keys>
   (`gpgv --keyring <that repository's gpg-only-active-keys/pubring.kbx> SHASUMS256.txt.sig SHASUMS256.txt`; Git for
   Windows includes `gpgv`), then the SHA-256 of the archive against the list (`certutil -hashfile <file> SHA256`). The
   pin file holds the same value for the archive.
3. Unpack the archive into `runtime`, so that `runtime\node-v<v>-win-x64\node.exe` exists. In PowerShell,
   `Get-AuthenticodeSignature` of that file should report a valid signature of the OpenJS Foundation.
4. Write any JSON into `runtime\runtime.json`, for instance what you checked.

To use the computer's own Node.js for a start, set `NEXUS_RUNTIME=system`. It is accepted only if it is 24.24.0 or later. Moving to a newer release is a change of `tools/runtime-pin.ts` after the
same checks; the pin does not follow new releases by itself.

## Starting without administrator rights

The product's npm scripts (`start`, `ui` and the demonstrations) start NEXUS with a restricted copy of your own sign-in
token: the Administrators group can only refuse, every privilege but traversal is removed, and the integrity level is
medium. git, the compiler, the browser and every program NEXUS starts get the same token. NEXUS checks what it holds when
it starts and prints it; if the rights cannot be taken away, nothing is started. This needs no account, service or setting
of Windows, and works with User Account Control switched off. Ctrl+C stops NEXUS as usual; its output is passed on through
the launcher, and it is given no console of the window you started it in.

What this does not give you:

- It is still your own account. Your files, NEXUS's folder, its `node.exe` and its source are within reach of NEXUS and of
  any program it starts without a tighter backend. The next start runs them again, with the rights of the window you start
  it from.
- Other programs on the computer, including the window you started from, can still hold administrator rights. With User
  Account Control off, everything you start yourself does.
- npm and the launcher keep the rights of your window while NEXUS runs.

`NEXUS_RIGHTS=inherit` starts with the rights of your window instead. `NEXUS_REQUIRE_STANDARD_RIGHTS` (any value) makes
NEXUS refuse to start when it has administrator rights, however it was started. `npm test` keeps your rights;
`npm run test:standard-rights` runs the tests without them. This is not a sandbox.

## Get it running

From a new copy of the folder:

1. Install NEXUS's own copy of Node.js ([below](#nexuss-own-copy-of-nodejs)), unless your Node.js is 24.24.0 or later and you
   choose it with `NEXUS_RUNTIME=system`.
2. `npm run demo` runs the scripted scenarios in the terminal. It needs no package, browser or git, and ends with the number
   of scenarios that passed.
3. Start NEXUS, open the address it prints and choose the owner password:

```
npm start
```

The other ways to start it, among them the internal test environment (`npm run ui`, which authorises no real work), are in
[quick-start.md](quick-start.md), and what the demonstrations show in [demo.md](demo.md).
On a new installation with owner sign-in, the [setup wizard](user-guide/01-getting-started.md#the-setup-wizard) opens
after you choose the password. Otherwise the **Setup guide** opens by itself on the first visit; it is under **Settings**. It lists what
is ready on this computer, what is missing and what still works without it. By the automated tests the pages have been checked in one browser
only, by script and without a window ([README](../README.md)).

### When something is missing

| What you see | What it means and what to do |
|---|---|
| `NEXUS launcher: not started. The pinned Node.js [...] is not installed` | Usual for a new copy: install it as above, or set `NEXUS_RUNTIME=system` if your Node.js is 24.24.0 or later |
| `NEXUS launcher: not started. The .NET Framework C# compiler [...] was not found.` | The compiler is expected under `Microsoft.NET\Framework64\v4.0.30319` in the Windows folder. Without it nothing is started on Windows |
| `NEXUS launcher: not started.` with `differs from the Node.js [...] that was verified` or `The pinned Node.js [...] is not there` | Install the pinned release again, or set `NEXUS_RUNTIME=system` for one start with a Node.js that is 24.24.0 or later |
| `[...] it was told to run without them, so it is not started` | The administrator rights could not be taken away, or that could not be found out ([troubleshooting.md](troubleshooting.md)) |
| `BLOCKED: the demonstration needs a browser` | Only `npm run demo:execution` needs one: see below |
| The setup guide shows Git as not found | Workspaces have no history until you install git |
| The type check says it cannot find `typescript` | Run `npm ci` |

For development, also:

```
npm ci
npm run typecheck
npm test
```

Tests that need a browser are skipped and reported as blocked when none is set up.

## Workspaces

A project works in a project folder. NEXUS can keep it itself, inside its own execution folder:
`var/operational/exec/workspaces`, or `var/ui-demo/nexus-05/exec/workspaces` for the demonstrations with local execution.
NEXUS makes a new one there, or you choose, by name, a folder that is already there (its name: letters, digits, `-` and
`_`, at most 64).

Or the project folder can be a folder of your own, anywhere on a drive of the computer NEXUS runs on: an existing codebase
used where it is, or one new, empty folder NEXUS makes where you say. You type its full path or choose it with **Browse**.
Nothing is copied or moved, and no repository is created. An optional blueprint folder holds requirement and engineering
documents. No project or blueprint folder may be, hold or be inside the folder where NEXUS keeps its records (`var`
inside the NEXUS folder, or the folder you start it with), and a blueprint folder and a project folder may not overlap. See [the user guide](user-guide/03-projects-and-assignments.md).

## A browser for local execution (optional)

By default NEXUS does not use the browser you browse with. It starts either a browser you name with `NEXUS_BROWSER_PATH` or
one you have placed in its own browser folder with the owner tool. (Setting `NEXUS_BROWSER_BACKEND=installed` asks for the
Google Chrome installed on the computer instead, started with a new profile of NEXUS's own. It is not recommended.)

```
node tools/browser.ts status
node tools/browser.ts install --version <version>
node tools/browser.ts install --version <version> --md5 <32 hex> --approve <version>
node tools/browser.ts use --version <version>
node tools/browser.ts rollback
node tools/browser.ts verify
```

`install` downloads Chrome for Testing from Google, under Google's terms, and only with your approval of that exact version
and a checksum you supply. NEXUS never downloads or updates a browser on its own. The tool was used to install Chrome for
Testing 159 on one Windows 11 computer, and the browser tests and `npm run demo:execution` were run with it there. Other
versions and computers have not been tried.

- **The version** is one from Google's list of Chrome for Testing downloads,
  <https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json>.
- **Without `--approve`**, `install` downloads and writes nothing: it says what it would do and from which address.
- **The checksum.** Google publishes none with that list. Its storage server reports an MD5 for each file:
  `curl.exe -sI <that address>` shows it in the `x-goog-hash` header (in base64) and, as seen on 2026-12-19, in hexadecimal
  as `ETag`.
- **`--sha256 <64 hex>`** can be given instead of `--md5`, or with it. It is the stronger check when you have the value from
  somewhere you trust, such as your own record of an earlier installation of that version: the tool prints the SHA-256 of
  what it installs and keeps it.

The files are not signed by their publisher, so a checksum taken from the server that sends the file shows damage, not
origin. `use` chooses among the installed versions, `rollback` goes back to the one in use before the last change, and
`node tools/browser.ts remove --version <version> --approve <version>` removes a version that is not in use.

### Chrome's sandbox needs to read the folder (Windows)

Chrome runs its network service in an app container, which can read the browser's files only if the folder says so. If it
does not, **Chrome runs that service with no sandbox**. Google's installer adds such an entry; an unpacked archive has none.
So on Windows `install` adds one to that version's folder and nowhere else: read and execute, nothing writable, for
Chrome's capability `lpacChromeInstallFiles`. It goes when the version is removed. `status` says whether the sandbox can
read each installed version. To add or take away the entry, for instance for a version installed before NEXUS added it:

```
node tools/browser.ts grant --version <version> --approve <version>
node tools/browser.ts revoke --version <version> --approve <version>
```

The entry is a permission, and it is necessary but not enough: see the next section.

Before it starts a browser from its own folder NEXUS also checks the entry, and does not start the browser without it. It also
refuses a browser folder that is reached through a folder link, or holds one, so keep the NEXUS folder on a path with no
links in it. The setup guide does not report either. `grant` covers only versions in NEXUS's browser folder. For a browser
you name with `NEXUS_BROWSER_PATH` the folder is not checked; what the started browser reports is.

### Qualifying the browser (Windows)

Chrome's network sandbox also needs an app container profile that Windows holds for your user, named after the exact path
of `chrome.exe`. Chrome makes it when it is started with your own user folders. NEXUS starts browsers with those folders
redirected, where Chrome cannot make it and then runs its network service **without a sandbox**. So on a fresh installation
browser checks are refused until you have done this once, for each installed version and again if you move the NEXUS folder:

```
node tools/browser.ts qualify --version <version>
node tools/launch.ts --rights standard -- tools/browser.ts qualify --version <version> --approve <version>
```

The first command only says what would happen. The second does it, without administrator rights (on a computer where your
window has none, `node tools/browser.ts qualify ... --approve` is the same):

1. It checks that the version's files are as installed, that the folder has no link and that the sandbox can read it.
2. It starts the browser as NEXUS does. If it reports itself sandboxed, nothing is changed; running it again is safe.
3. Otherwise it starts it once with the standard user variables of Windows and no other variable of your window, headless,
   on a blank page, with a new empty browser profile and NEXUS's closed gate as its only way out.
4. It starts it as NEXUS does again and says whether it is qualified. If not, browser checks stay refused.

**What changes, for your Windows user only:** the profile `cr.sb.net` plus 40 hexadecimal digits (a folder under
`%LOCALAPPDATA%\Packages` and Windows' entry for it under `HKCU`), and possibly values under
`HKCU\Software\Google\Chrome for Testing`.

**Removing it and recovering.** `node tools/browser.ts unqualify --version <version> --approve <version>` removes the
profile of that version's path with Windows' own `DeleteAppContainerProfile`; do it before removing the version or the
NEXUS folder. Close NEXUS first. To recover from a failed or withdrawn qualification, run `qualify` again; if the folder was
moved or deleted first, the empty profile folder stays under `%LOCALAPPDATA%\Packages`, unused.

**What is verified.** An independent review qualified one fresh installation on one Windows 11 computer (Chrome for Testing
159.0.8154.112, a separate disposable clone): the browser was refused before `qualify`, used by `npm run demo:execution`
after it, and refused again after `unqualify`, which removed the profile. Other computers, Windows builds and Chrome
versions have not been tried. One thing is unexplained: a sandboxed browser can rarely be refused because its report shows
one renderer "Not Sandboxed". `qualify` does not address that case.

The same sequence behaved the same way in a later run of a publication copy (Chrome for Testing 159.0.8154.112) in a clean
folder on an existing Windows 11 installation, where NEXUS had been run before. That was not a fresh Windows, and its test
suite had intermittent failures ([known limitations](release-notes.md#known-limitations)).

On Windows the browser is started in a job with memory, processor and process caps. Chrome for Testing 159 ran inside it on
one computer, with its own sandbox working there; see "Qualifying the browser" above for what that depended on, and [troubleshooting.md](troubleshooting.md) if
a browser does not start.

## A Linux backend (optional, off, not an isolation)

NEXUS can run a program in a disposable WSL container. It is off, has never been run against the real engine, claims no
file or network isolation, and **no run uses it even when activated**, because NEXUS requires operating-system guarantees it
does not give ([security.md](security.md)). There is no reason to activate it today.

If you want to look at it all the same, it needs:

- WSL 3.0.5 or later with `wslc.exe` in the WSL folder under Program Files, and an existing `wslc` session store.
- A `wslc` settings file that says outright `hostLoopback: none`, `defaultBindingAddress: 127.0.0.1`, `cpuCount`,
  `memorySize` and `maxStorageSize`.
- A Node.js image you have pulled yourself, and a JSON file naming it by digest, for example
  `{ "image": "node@sha256:<64 hex digits>", "nodeVersion": "24.12.0" }`.
- `NEXUS_CONTAINER_BACKEND=wslc` and `NEXUS_CONTAINER_CONFIG=<that file>` set for the NEXUS process only.

NEXUS downloads nothing for it and changes no setting. With both variables set, its readiness check creates, runs and
removes a container.

## Windows AppContainer (optional, off)

A stronger Windows backend is built. It has been tried on one Windows 11 computer with disposable projects
([security.md](security.md) says what was seen there and what it does not do). Activating it lets NEXUS create and delete AppContainer profiles for its own runs and change the access
lists of its own run and workspace folders. It needs both of these, and NEXUS writes neither:

- A file `var/sandbox/activation.json` holding the owner's statement, word for word, and an installation id of eight
  hexadecimal digits (`statement`, `installation`; the wording is in `src/isolation/activation.ts`).
- `NEXUS_APPCONTAINER` set to `required` for the NEXUS process. (`available` makes it ready and runs its trials, but nothing
  in the product asks for it then.)

`node --disable-warning=ExperimentalWarning --disable-sigusr1 tools/launch.ts --rights standard -- native/sandbox-verify.mjs`,
with the same variable set, makes it ready, tries it and prints what it found. No identity is made by a NEXUS that holds
administrator rights, or whose folder another account can change. While it is required, no script, test or server of a run starts on a weaker backend, and a
development server is reached only through NEXUS ([security.md](security.md)). If `NODE_TEST_CONTEXT`
is set, as it is in whatever a Node.js test run starts, nothing is activated: the switch is refused with the reason, and
with `required` no program runs.

### Switching it off

NEXUS takes back what an interrupted run left only while it is activated: at its next start, and when the command above is
run. Switched off first, those AppContainer profiles and access entries stay. So, in this order:

1. Stop NEXUS.
2. With the activation record and `NEXUS_APPCONTAINER` still as they were, run the `native/sandbox-verify.mjs` command
   above. It takes back what was left (and makes and removes two trial identities). Read what it prints: a `warning:` line
   says that an identity could not be removed, so run it again before you go on. Unless it says `ready`, or that trials
   failed, it may not have got as far as taking anything back: put right what it names and run it again.
3. Only then unset `NEXUS_APPCONTAINER` and delete `var/sandbox/activation.json`.

If it was already switched off, write the record again with the same `installation` id (profiles are found by it), set the
variable and do these steps.

## A different version of NEXUS, and going back

NEXUS has no installer and updates nothing by itself: a different version is a different set of its files. Before you change
them:

1. Stop NEXUS and copy `var/operational` to a folder outside NEXUS's. It holds your records, workspaces and signing key, so
   keep the copy as private as the original.
2. Change NEXUS's files and leave `var/` where it is. Keep the folder at the same path: records name workspaces by their full
   path.
3. If `tools/runtime-pin.ts` now names another release of Node.js and you use NEXUS's own copy, add that release beside the
   old one (above).

There is no migration between database versions. A database with another version number is refused at start, not converted
([troubleshooting.md](troubleshooting.md)). A number that matches is not a promise: not every change in what is recorded
raises it, and the record of local execution (`exec/execution.db`) has none. Running an earlier version of NEXUS on records
a later one has written has not been tried, and the earlier one may not know of what was kept in them.

Before going back to a version older than this one, settle any project that says a branch switch never finished: an older
version does not know of it, and would run on the mixture.

To go back, stop NEXUS, put the earlier files back, move `var/operational` aside and put your copy in its place, under the
same name. Nothing done since the copy was made is in it, workspace files included, and a receipt or chain head you noted
since then will not match it ([integrity.md](integrity.md)).

## Where things are kept, and removing NEXUS

Everything NEXUS writes itself is under `var/` in its folder:

| Folder | Holds |
|---|---|
| `var/operational` | Under `exec/switch-kept`, the files that branch switches replaced or removed, which only you delete; the records, the owner sign-in and the provider record of operational mode, the key that signs its evidence packages (`evidence-signing.key`), the key your browser recognises this NEXUS by (`server-identity.key`: without it, browsers and paired devices have to be introduced again), the settings folders of provider connections, and in `exec/workspaces` its workspaces |
| `var/ui-demo` | Demonstration records, their workspaces and their signing keys; safe to delete |
| `var/demo`, `var/exec-demo`, `var/demo-provider` | Output of the command-line demonstrations |
| `var/browsers` | Browsers you installed for NEXUS |
| `var/jobhost`, `var/native`, `var/launch` | Helper programs NEXUS built |
| `var/desktop` | The program behind the desktop icon, its start options and its log |
| `var/container`, `var/sandbox` | Working files of the two optional backends |

To remove NEXUS:

1. Copy out of its workspaces what you want to keep, and export any evidence you want. If you made the desktop icon,
   `npm run desktop:uninstall`.
2. Stop it. If you activated AppContainer, [switch it off](#switching-it-off) first, while the folder is still there.
3. If you qualified a browser, remove its profile with `unqualify` (above) while the folder is still there.
4. Delete its folder. The browsers you installed for it, with their permission entries, are inside.
5. If you installed NEXUS's own copy of Node.js, delete the `runtime` folder beside it (or the one `NEXUS_RUNTIME_DIR`
   names), and unset any `NEXUS_` variables you set yourself.

It installs no service and no startup entry. A browser NEXUS starts does leave a little in your Windows user's own
settings, which deleting the folder does not remove. Chrome for Testing 159, seen on one computer, can write values under the
registry key `HKCU\Software\Google\Chrome for Testing`, which every Chrome for Testing of your account shares, and made
an empty AppContainer profile for its network sandbox (a folder named `cr.sb.net` and a long hexadecimal number, under
`%LOCALAPPDATA%\Packages`). Other versions may leave other things.

Evidence packages your browser saved and receipts you wrote are where you put them. The two optional backends can leave
things outside NEXUS's folder once you have activated them: AppContainer profiles and access entries (NEXUS removes them
when a program ends, and what was left over only while still activated: see [Switching it off](#switching-it-off)), and your
WSL container settings, image and session store, which you made and remove yourself.
