# Troubleshooting

NEXUS does not delete or replace your records to repair itself. When it cannot start, it says why and, for the cases below,
what you can do.

## Starting

| What you see | What to do |
|---|---|
| Another NEXUS is already running | Stop it with Ctrl+C in its terminal |
| The port is in use | Stop what is using it, or choose another port: `npm run ui -- --port 5123`, or `npm start -- --port 5123`. The two dashes are needed |
| PowerShell says that running scripts is disabled, about `npm.ps1` | Type `npm.cmd` in place of `npm`, or use Command Prompt. No setting of Windows needs to change |
| A database is damaged or is not a database | Keep the files. Restore the folder from a copy, or move them elsewhere to start empty |
| The record was written by another version | Use that version, or move the database (with its `-wal` and `-shm` files) elsewhere |
| The sign-in record was written by another version | Use that version, or move `auth.db` elsewhere and choose a new password. Projects are kept |
| The provider record was written by another version | Use that version and keep `providers.db` |
| It asks for Node's `--disable-sigusr1`, or `--providers needs --execution` | Use the `npm run` and `npm start` commands, which pass both |
| `--host` is refused | Only `127.0.0.1` is allowed |
| A warning about administrator rights | Start NEXUS with `npm start` or another of its npm scripts, or from an account or terminal without them |
| A message beginning `NEXUS launcher:` | See [install.md](install.md), "When something is missing" |
| `it was told to run without them, so it is not started` | Start it with `npm start` or another of its npm scripts, which take the rights away. If it still says so, `NEXUS_RIGHTS=inherit` (with `NEXUS_REQUIRE_STANDARD_RIGHTS` unset) starts with your window's rights, administrator rights included if it has them |
| `the signing key in the data folder could not be used` | The key file is damaged or cannot be read. Exports are unsigned and say so until it can. Moving the file away makes a new key, with another fingerprint |
| `the record's history could not be sealed` | No chain head is given for this start. Check the record ([integrity.md](integrity.md)) |
| A warning that other accounts can change NEXUS's files | Move the folder inside your user profile, or restrict its permissions |

## The page

| What you see | What to do |
|---|---|
| The page refuses to load data | Open exactly the address NEXUS printed, including `#key=...&id=...`. The key changes at every start; the `id` does not |
| Locked out after wrong passwords | Wait; the delay grows from 30 seconds to 15 minutes. **Emergency halt** still works |
| Forgotten password | Stop NEXUS and delete `var/operational/auth.db` and its `-wal` and `-shm` files |
| Signed out by itself | On the host a sign-in ends after 30 days without use; on a paired device after 7 days without use or 30 days in all. Clearing the browser's data also signs it out |
| "names a different NEXUS from the one this browser keeps" | The address was not used. After a real reinstall: [close its tabs, clear the site's data, then open the printed address](security.md#replacing-the-identity-a-browser-keeps) |
| "could not be shown to be your NEXUS" | Do not reload or type your password. Check that NEXUS is running; if the warning stays, see [security.md](security.md#another-program-on-nexuss-port) |
| "Connection to NEXUS lost" | The page keeps trying. Work on the host goes on. If it stays, check that NEXUS is running and that the network or VPN is up |
| A remote browser gets `DEVICE_REQUIRED`, `HOST_REFUSED`, `PUBLIC_REFUSED` or `INSECURE_TRANSPORT` | The device is not paired; the address is not the one given in `--remote-url`; it came from a public address without `--remote-public`; or it did not come over HTTPS ([remote-access.md](remote-access.md)) |
| The page does not answer for a moment | Some work, such as counting a very large workspace or sealing a large history for the first time, runs in one piece. Every control waits for it |
| An export takes some seconds | A large record takes a while to clean and write out. NEXUS goes on answering meanwhile |

## Work that does not move

| What you see | What it means |
|---|---|
| A decision is waiting | Open it from **Activity** or the control panel |
| A step waits: the built-in implementer (or reviewer) works in a browser | None is set up, or the limit on browsers is 0. The step has not been started and no attempt is used. See [install.md](install.md), restart NEXUS and run the step again |
| An assignment is blocked with `execution time bound exceeded` | A step ran past its time limit. The message says which limit and where it was set. Raise it if the work needs longer ([quick-start.md](quick-start.md)), then approve the retry. The retry may be charged again |
| `COMPLETED_WORK_WAITING` | A run had finished its work when it was cut off. Choose **Use the finished work** or **Allow running it again** |
| The browser was not started, and the message names its job or its caps | Windows could not apply its limits, so it was not started. The message gives the reason |
| The browser reached its memory or process cap | It runs under the limits of the assignment; raise them under **Limits**. The process limit has an effect only above 64. At its memory cap a browser may stop answering without ending |
| A browser check fails with "the browser is not used" | The started browser did not report itself sandboxed. See "Qualifying the browser" in [install.md](install.md); `status` showing that the sandbox can read the folder does not settle it |
| `tools/browser.ts status` says Chrome's sandbox cannot read a version | Its network service would run without a sandbox. Add the entry with `grant` ([install.md](install.md)) |
| `npm run demo:execution` prints `BLOCKED` | No browser is set up for NEXUS |
| Blocked: a permission or command was refused | The project's settings or the role do not allow it |
| A run takes long at the point where it needs a browser | It waits until the limit leaves one free, and the wait counts against the run's time. Raise **Browsers open at once** under **Limits** |
| A workspace is refused | See below |
| The run's folders kept changing while they were measured | Something was still writing to them. Try again |
| A server of a run fails to listen with `EACCES` | It has to listen on `127.0.0.1` or `localhost`, named: without a host name is refused, and so is `https` |
| A run's program cannot connect: `EACCES` or `ECONNREFUSED` | A run reaches only its own servers. `ECONNREFUSED` means nothing of the run serves on that port |
| An interrupted run | Choose **Recover run**, then decide what happens next |
| Everything is halted | **Clear halt**, after finding out why it was halted |

## Provider runs

| What you see | What to do |
|---|---|
| A role shows **Not configured** | Open **Providers** and choose a provider connection for it. Nothing runs for the role until you do, and no script takes its place. A role that an earlier version had set to a scripted stand-in says so: choose a provider connection for it |
| A connection is not ready | Open **Providers**: it says what is missing, what to do and who can do it |
| **Start assignment** says a role has no provider connection | Operational mode: open **Providers** and choose a connection for each role named. Nothing was started |
| Blocked with `CANDIDATE_UNKNOWN`: NEXUS did not see the workspace as the candidate's run left it | Set that role back to no connection for this assignment ([providers.md](providers.md)) |
| Blocked, saying the workspace holds changes outside the authorised paths | Put the named files back as they were, then retry. NEXUS undoes nothing itself |
| Blocked with `UNSETTLED_CHANGES`: NEXUS stopped before it had read what an earlier run did | Put the named files back as they were, or retry to keep them as they are |

## A workspace is refused

A workspace may not hold a link, git data, a file with more than one hard link, a name Windows treats specially or a file
with an extra data stream. It may not be nested more than 32 folders deep or hold more than 5000 entries or 64 MiB. The
message says which.

That is for a workspace NEXUS keeps itself, inside its own execution folder, `var/operational/exec/workspaces`
(`var/ui-demo/nexus-05/exec/workspaces` for the demonstrations).

A project folder of your own (**Open an existing project folder**) is held to the same rules with three differences: it
may be anywhere on a drive of the computer NEXUS runs on; folders of version-control data, installed dependencies and caches (`.git`,
`.hg`, `.svn`, `node_modules`, `.venv`, `venv`, `__pycache__`; folders only, not files of those names) are not looked
into, not counted and not part of the comparison of a candidate; and it may hold
up to 50,000 entries and 1 GiB.

| What NEXUS says about a folder you chose | What to do |
|---|---|
| Drive X: is not available on this computer right now | Connect the drive, or choose a folder on another one |
| There is no folder at ... It may have been moved, renamed or deleted | Put the folder back, or correct the path |
| ... is a file, not a folder | Give the folder that holds it |
| NEXUS is not allowed to read ... | Give the account NEXUS runs under permission to read the folder |
| ... is a link to another place / is reached through a link | Give the real path, which the message names |
| A network location cannot be a project folder in this version | Use a folder on a drive of this computer |
| ... is, holds or is inside the folder where NEXUS keeps its own records | Choose a folder apart from NEXUS's own records folder, which the message names. This applies to project and blueprint folders |
| ... is not a full path / goes through "." or ".." | Give the whole path from the drive, for example `C:\Projects\my-app`. Nothing was made |
| `FOLDERS_OVERLAP`: the blueprint folder is, holds or is inside the project folder (or the other way round) | Choose a blueprint folder outside every project folder, and a project folder outside every blueprint folder |
| give the path of the blueprint folder; the one this project has was left as it is | To change it, give a folder. To remove it, press **Remove the blueprint folder** |
| PARTIAL: ... The Architect and the Reviewer do not get the whole blueprint | Press **Show what is handed over** in **Project settings** to see what was left out and why. A folder such as `.git` or `node_modules` in the blueprint folder is never opened and counts as left out; keep the documents apart from a repository if you want the delivery complete. Split or shorten documents, or point the blueprint at a smaller folder |
| `COMMAND_REFUSED`: NEXUS's own confined terminal does not run in a project folder you selected | Expected. What the command or test was to show is not verified. Use a provider with its own tools (Claude Code, Codex) for that role, or a NEXUS workspace |
| ... is, holds or is inside the folder of another project | Two projects cannot work in the same files: choose another folder |
| ... cannot be used as it is: more than 50000 entries | Move generated or bulky files out, or choose a smaller folder of the project |
| ... is already there (when making a new folder) | Choose **Open an existing project folder** to work in it |
| `BLUEPRINT_UNAVAILABLE`: the blueprint folder of this project cannot be read | Make it available again, or change or remove it under **Project settings**. The run was not started |

NEXUS never uses another folder in place of one that is not there. The project keeps naming the folder you chose, and
nothing runs in it until the folder is back or you choose another (between runs, and before work was planned against it).

- Downloaded files often carry a data stream. In PowerShell, `Unblock-File` takes away the mark of a download and
  `Remove-Item -Stream` any other stream.
- A name Windows treats specially (ending in a dot or space, or a device name such as `nul`) is deleted in PowerShell with
  `[System.IO.File]::Delete($path)` for a file, or `[System.IO.Directory]::Delete($path, $true)` for a folder, where `$path`
  is `\\?\` followed by its full path. `Remove-Item` can report success and leave it. Check the path twice: this deletes
  without asking.

## Stopping NEXUS

A NEXUS started by the desktop icon has no terminal: stop it with **Stop NEXUS** in the Start menu or `npm run desktop:stop`.

A run that is working when you stop NEXUS is recorded as interrupted. After the next start NEXUS repeats the step by itself
only where it knows the run was never carried out ([remote-access.md](remote-access.md)); otherwise it asks you. The stopped run does not use up one of the step's attempts, though it still counts towards the assignment's limit
on runs. The result of a run that a halt or a pause had cut off is set aside.

Ctrl+C waits until the folders that runs left are deleted, which can take a while after a run that made very many files.
Ctrl+C a second time stops without waiting; the next start finishes the deletion.

## Development

| What you see | What to do |
|---|---|
| Tests reported as skipped with `BLOCKED` | They need a browser or another thing that is not set up. They have not passed |
| Tests reported as `todo` that fail | Known weaknesses of the Node.js release in use. A newer 24.x should pass them |
| The type check cannot find its compiler | Run `npm ci` |
