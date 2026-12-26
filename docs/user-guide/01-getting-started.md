# 1. Getting started

[Contents](README.md) · Next: [Providers and consent](02-providers.md)

## Introduction and architecture

NEXUS is a web application that runs on your own computer. You write what you want; three roles, each on an AI provider you
connect, plan it, build it and check it; you approve the plan and accept or reject the result.

```mermaid
flowchart LR
    You((You, the owner)) <--> UI[NEXUS in your browser]
    UI <--> Engine[NEXUS engine and records<br/>on this computer]
    Engine --> A[Architect]
    Engine --> I[Implementer]
    Engine --> R[Reviewer]
    A & I & R --> P[The provider you chose for each role<br/>Claude Code, Codex or Ollama]
    I --> F[(Project folder)]
```

The engine decides what happens next, not the models. A role cannot approve its own work, and nothing is accepted until you
accept it. NEXUS holds no provider key: a vendor's program uses the sign-in you made in it.

## Prerequisites and installation

- Windows 11, x64 (the only system tested).
- Node.js, and NEXUS's own copy of Node.js 24.24.0: see [install.md](../install.md).
- At least one provider: Claude Code or OpenAI Codex installed and signed in by you, or Ollama with a model.
- **Install the native Windows programs.** NEXUS runs `claude.exe` and `codex.exe` themselves. It does not run a script
  shim such as the `claude.cmd` or `codex.cmd` an npm installation leaves, so choose the maker's native installer.
- An ordinary terminal. A real provider is refused when NEXUS has administrator rights.
- The C# compiler of the .NET Framework that comes with Windows: NEXUS builds its launcher and the desktop icon with it.
- Optional: git, without which a project folder has no history; and a
  [browser set up for NEXUS](../install.md#a-browser-for-local-execution-optional), needed for browser checks.

### Install, step by step

There is no installer.

1. Put the NEXUS folder inside your user profile, where only your account can write
   ([why](../install.md#put-it-somewhere-only-you-can-write)).
2. Install Node.js, then NEXUS's own copy of Node.js in a `runtime` folder beside the NEXUS folder
   ([how to fetch and check it](../install.md#nexuss-own-copy-of-nodejs)).
3. Install at least one provider with its maker's own installer and sign in inside it: Claude Code with a subscription,
   Codex with a ChatGPT plan, or Ollama followed by `ollama pull <model>`.
4. Open an ordinary terminal in the NEXUS folder and run:

   ```
   npm start
   ```

5. Copy the address it prints into your browser and choose the owner password ([first launch](#first-launch-and-signing-in)).
6. The setup wizard opens. Follow it, or leave it for later ([the setup wizard](#the-setup-wizard)).
7. Optional: give NEXUS a desktop icon and Start menu entries (next section) and start it with a double click.

## The desktop icon

Once, in the NEXUS folder:

```
npm run desktop:install
```

This puts **NEXUS** on your desktop, and **NEXUS** and **Stop NEXUS** in the Start menu under NEXUS, for your Windows account
only. It needs no administrator rights, adds nothing that starts with Windows and downloads nothing: it builds a small
program with the C# compiler of Windows into `var\desktop`. NEXUS's own Node.js must be set up as for `npm start`
([install.md](../install.md)). The folder may have spaces and letters of any alphabet in its path. **If you move the folder or change which Node.js you
use, run the command again.**

- **On the desktop:** a shortcut named **NEXUS**, with NEXUS's own icon (four coloured points joined into an N). Double-click
  it.
- **In the Start menu, in the NEXUS folder:** **NEXUS**, the same as the desktop icon, and **Stop NEXUS**.

### The first time

Choose the owner password from a terminal before using the icon: run the command that `desktop:install` prints (`npm start`
with your port and options), copy the address it prints into your browser, choose the password, then stop it with Ctrl+C.
Until then the icon only says so. It never carries the access key that choosing a password needs.

### Opening it

Double-click **NEXUS**. If NEXUS is not running it is started in the background, without a terminal window, and your default
browser opens its page when it is ready (the first time can take longer). If it is running, only the page is opened. Clicking
again, or several times at once, never starts a second one. The icon does what `npm start` does: it calls no model by being
opened, and, as at any start of NEXUS, [work that was authorised and safe to take up again is taken up](06-limits-stopping-recovery.md#interrupted-runs-recovery-and-retry).

The icon opens the page without the access key, so it relies on your browser being signed in, which it stays for 30 days
of use and across restarts. **If the page asks for the access key** (you signed out, were unused for 30 days, or use another
browser): choose **Stop NEXUS**, then run the [terminal command](#the-terminal-command) in a terminal, copy the address it
prints into your browser, sign in, stop it with Ctrl+C and use the icon again.

### The terminal command

A browser stays signed in for one address, port included. Signing in from a terminal therefore has to use the icon's port,
and should use its other options too, or that NEXUS behaves differently (without `--confirm-every-change` it asks for fewer
confirmations; without the remote options no other device reaches it). `desktop:install` prints the command, and
`var\desktop\desktop.log` begins with it after each start from the icon. With the default port and no options it is:

```
npm.cmd start -- --port 4780
```

### Stopping and restarting

Closing the browser does **not** stop NEXUS. To stop it, choose **Stop NEXUS** in the Start menu (or `npm run desktop:stop`);
it says when it has stopped. It also stops a NEXUS started with `npm start` from this folder. Work that was running is
recorded as interrupted. To restart, stop it and open the icon again. To have a halt instead, with NEXUS left running, use
**Emergency halt all**.

**Close NEXUS's tabs before you stop it**, and do not open its address while it is not running: a page loaded then comes from
whatever holds the port ([what that means](../security.md#another-program-on-nexuss-port)).

**Emergency halt all** and **Stop NEXUS** are not the same:

| | Emergency halt all | Stop NEXUS |
|---|---|---|
| Who can | A page that is signed in, or one opened from an address with the access key | Anyone at your Windows account; no password or key |
| What happens | Agents' runs are stopped and their programs ended (a program that detached itself can be missed); NEXUS keeps running and stays halted until you clear the halt | NEXUS ends. No halt is set |
| Afterwards | Nothing restarts by itself | At the next start, work that was authorised and safe to take up again is taken up |

The icon's page has no access key, so if it is signed out it cannot halt: use **Stop NEXUS**. That is not a halt. To keep
work from being taken up again, sign in from a terminal and halt or pause it there.

When **Stop NEXUS** has finished, a message box titled NEXUS says `NEXUS has stopped.` Choose **OK**.

### When it does not start

A message box says why, and `var\desktop\desktop.log` has the rest. For example, when another program holds the port, it
says that the port is already used, so NEXUS did not start, and how to install the icon again with another port. Choose
**OK**, then deal with what the message names. ([Troubleshooting](08-troubleshooting.md#the-desktop-icon))

### Start options

NEXUS from the icon listens on this computer only. Options of `npm start` that you want every time are given at
installation, for example `npm run desktop:install -- --port 5123`, or the `--remote-url` options of
[remote access](../remote-access.md), which is never switched on unless you give them here.

**Changing the port means signing in again**, because your browser keeps its sign-in for the old one: after installing with
another port, use the [terminal command](#the-terminal-command) once.

Installing again **keeps** the options you gave before. One you give again replaces its old value and the others stay. To
drop them, add `--reset` to the options you want instead:

```
npm run desktop:install -- --port 5123 --reset
```

### Removing the icon

```
npm run desktop:uninstall
```

The shortcuts and `var\desktop` are removed, with the start options, which the command prints. Projects, sign-in, providers, consent, history and settings are kept, and
`npm start` works as before. A running NEXUS is not stopped: stop it first.

## First launch and signing in

Start NEXUS from a terminal the first time, and copy exactly the address it prints into your browser. Do not click it: a
clicked link puts the address, access key included, on the browser's command line, where other programs can read it. It is
of the form `http://127.0.0.1:4780/#key=...&id=...`; copy all of it. The key in it belongs to this session: do not share it.
The `id` is how your browser recognises your NEXUS afterwards and sends your sign-in to nothing else
([why](../security.md#another-program-on-nexuss-port)). That protection starts **after** this first visit: follow
[the first visit, safely](../security.md#the-first-visit-safely) before you choose a password. The first time, you choose the owner password, at least 12 characters. It cannot be recovered, only reset.

![The first-run screen asks for the owner password, twice](images/first-run.png)

1. The new password.
2. The same again.
3. **Create password**.

On a new installation the [setup wizard](#the-setup-wizard) opens next.

You stay signed in across restarts. NEXUS asks for the password again only for what cannot be taken back: accepting a
result, rejecting an assignment, exporting evidence, changing the password, settling an unknown cost, deleting files a run
left and changing which of them NEXUS may delete by itself. To be asked for
every change, start with `npm start -- --confirm-every-change`.

**Settings** holds the time zone, the layout and your account.

![Settings, with the owner account buttons](images/nexus-settings.png)

1. **Security and sessions**: who is signed in, paired devices and recent security events.
2. **Change password**.
3. **Sign out everywhere** ends every session.

## The setup wizard

The wizard takes a new installation from the password to the first project in four stages: find the AI programs on this
computer, set them up, choose a default team, and start. Nothing in it calls a model, installs or downloads anything, or
signs in anywhere. Every stage can be left: **Skip for now** goes on to the next, **Add later** closes the wizard, and
**Settings, Open setup wizard** brings it back where you were. It opens by itself only on a new installation: one that
already has a project or a connection is never taken into it, and it changes nothing you have set up.

### 1. Find providers

![The first stage of the wizard, before a scan](images/wizard-find.png)

1. **Scan this computer**. NEXUS looks for program files where their installers put them and on the PATH, and asks the
   supported ones about themselves, as the table below says. To look in one more folder, give its full path above the
   button. It is not searched into, and a folder on a network share or mapped drive is refused.
2. **Skip for now**.
3. **Add later** closes the wizard.

![After the scan, each program with where it stands](images/wizard-scan.png)

1. **Scan this computer** looks again.
2. One program and where it stands.
3. **Continue**.

| Program | What a scan asks it | What it does not check |
|---|---|---|
| Claude Code | Its version | Whether you are signed in, and which models your account has |
| OpenAI Codex | Its version, and how it is signed in | Which models your account has |
| Ollama | Its version, its models and each model's reasoning settings, on this computer | Whether a model is good enough for a role |

**Only this computer's own drives are looked in.** Folders of the `PATH` or of your Windows profile that are on a network
share, a mapped drive, or a link that leads to one are passed over, both by the scan and by NEXUS's own search for a
program. If a program of yours is there, type its full location under **Program location**: what you name yourself is used.

| Mark | What it means |
|---|---|
| **Supported** | NEXUS has it and found it usable. Nothing is connected yet |
| **Connected** | A connection of it has your consent and is ready |
| **Unavailable** | NEXUS has it, and it cannot be used here as it is: not found, not signed in, or not running |
| **Discovered, unsupported** | Its program was found by its file. NEXUS cannot connect it |
| **Unsupported** | NEXUS cannot connect it, and it was not found |

LM Studio, llama.cpp, GPT4All, Gemini CLI and GitHub Copilot CLI can be discovered and **cannot be used**: NEXUS has no
adapter for them.

### 2. Set them up

![The second stage, with one program missing](images/wizard-setup.png)

1. A program that is missing says what NEXUS needs (the native program), where its maker's own installation
   instructions are, and how you sign in to it. You do both yourself, then press **Check again** at the foot of the stage.
2. **Save the location**, for a program installed somewhere unusual.

### 3. Default engineering team

Optional. It is what a **new** project is offered; each project keeps its own roles, and projects you have are not touched.

![The default team, with two roles chosen and one left open](images/wizard-team.png)

1. The provider of a role, then its model and reasoning effort. Under them it says who pays: your subscription, nobody (a
   model on this computer), or your account, separately.
2. What may be charged or uses your allowance has to be accepted by you, role by role. A Claude Code or Codex
   connection is for your subscription only: **API-key authentication is refused.** Codex signed in with a key is not
   started. Claude Code says how it is paying once it has started, and NEXUS stops a run that reports a key; a request
   already sent by then could still be charged to that account.
3. **Save as my default team** makes the connections these choices need, as the Providers screen would.

**A saved choice is never dropped for you.** If its provider is unavailable for the moment, or its connection has been
removed, the role says so and saving keeps it as it was. To clear a role, choose **Not chosen** in it and save; to clear
them all, press **Clear the default team**.

![The consent of a connection, asked for in the wizard](images/wizard-consent.png)

1. The same risks and the same [consent](02-providers.md#persistent-consent) as anywhere else in NEXUS. Saving a team
   consents to nothing.
2. **Give consent**. Left alone, the connection runs nothing and the last stage says so.

### 4. Ready

![The last stage after some of it was left open](images/wizard-ready-partial.png)

1. The default team, with any role left open.
2. What is still outstanding.
3. **Create your first project**. With a default team, the new project dialog offers **Use my default team**: it sets
   those roles on a project that has a workspace. The dialog first names any saved choice that is unavailable or waits for
   your consent, and leaves out one whose connection has been removed.

![The last stage when every step was skipped](images/wizard-ready-skipped.png)

1. What was skipped is listed.
2. **Create your first project**.
3. **Finish**. NEXUS works without any of it: a role with no connection is **Not configured** and runs nothing.

![Settings, where the wizard is opened again](images/wizard-settings.png)

1. **Open setup wizard**.

## Dialog windows

Every dialog of NEXUS behaves as a window: Providers, Provider runs, Approvals, Settings, a new project, assignments, role
configuration, the setup wizard, and the sign-in and password confirmations.

![A dialog with its window controls numbered](images/window-controls.png)

1. **The title bar.** Drag it to move the dialog. Double-click it to maximise the dialog, and again to restore it.
2. **Maximise** (or **Restore**), beside Close.
3. **Close.** The first-run and sign-in screens have none: they are the way in.
4. **An edge or a corner.** Drag it to change the size.

![The same dialog maximised](images/window-maximised.png)

1. **Restore** puts the dialog back to the size and place it had.

- The title bar stays in view while the rest of a dialog scrolls. So do the dialog's own buttons, the ones that finish or
  move on, such as **Save**, **Cancel**, **Create project** and **Continue**. A button that belongs to one part of a dialog
  stays with the text that explains it and scrolls with it: **Archive project**, **Save limits** or **Give consent**.
- A dialog is kept inside the window of your browser. When that gets smaller the dialog is drawn inside it, and it goes
  back to where you left it when there is room again.
- NEXUS remembers where you leave each kind of dialog, with your other layout preferences. The sign-in screens are
  remembered only until the page is reloaded. **Settings, Reset window positions and sizes** clears it all.
- The keyboard works as before: Tab stays inside the dialog, Escape closes what can be closed, and **Maximise** is a button
  you can reach with Tab. What Tab moves to is scrolled clear of the buttons at the foot. Moving and sizing need a mouse,
  pen or finger: there is no way to do either from the keyboard.
- Made as small as it goes, the first-run form does not show its button at once: scroll to reach it.
- A dialog stays modal: the page behind it waits, and a confirmation asks for what it asked for.

### On a phone or a small touch screen

This is a window up to 600 pixels wide, or a touch screen up to 1024 pixels wide. Dialogs are not moved, sized or
maximised there. What they do depends on which dialog it is:

| Dialog | On the small screen |
|---|---|
| The workspace's dialogs: Providers, Provider runs, Approvals, Settings, a new project, assignments, role configuration, the setup wizard and the rest | **Fills the whole screen.** |
| Sign-in, first-run and password confirmations | **Fits the screen**: a box in the middle, no larger than the screen, that scrolls under its title when it is longer. |
| The role box of the demonstration (without provider connections) | **Fits the screen**: a box under the top bar that scrolls under its title bar; **Close** stays. |

## The interface

![The empty workspace with its parts numbered](images/overview.png)

1. **New project**.
2. Your **projects**. A number beside one means decisions are waiting in it.
3. The **role panels**: what the Architect, the Implementer and the Reviewer said and did.
4. **Engineering Control**: the selected project's decisions, status and delivery.
5. **Emergency halt all**: stops all agent work, at any time, without a password. A program that detached itself can be missed.
6. **Expert** shows the stored record behind each panel. **Normal** shows the conversation and your decisions.

The side list also holds **Activity** (all projects at a glance), **Approvals** (every decision waiting, in any project),
**Providers**, **Provider runs**, **Limits** and **Settings**. The boxes under the role panels say "not delivered": a
message typed there is not sent to a running role.
