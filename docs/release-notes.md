# Release notes

## NEXUS by Proteus v0.9.0

The first downloadable release: the source, as a Windows archive with its SHA-256. There is no installer; you set NEXUS up
from its folder ([install.md](install.md)). It is an early release, not production-ready software.

### Since the published v0.7.0

- **The Architect directs the work.** It instructs the Implementer, tells the Reviewer what to verify, judges every
  requirement itself and decides what happens next. A failed review goes to the Architect, not straight back.
- **One conversation for each role.** Claude Code and Codex roles are resumed for follow-ups and corrections.
- **Unattended operation.** Each provider's own limits apply by default. Correction rounds stop at five unless you choose
  otherwise. A fault in the form of an answer is handed back to its author. Where work stops getting anywhere, you are asked.
- **Project storage.** NEXUS's working files live in `.nexus` inside your project. Accepted work is copied into a
  delivery folder. Storage figures and a password-confirmed purge of development files.
- **Ending an assignment** you will not finish, with your password.
- Codex has now been run live as Implementer and Reviewer as well as Architect.

### Supported

| | |
|---|---|
| Platform | Windows 11, x64. Other systems are untested |
| Runtime | Node.js 24.24.0 (NEXUS's own copy), npm from a Node.js 24, the C# compiler that comes with Windows. git is optional |
| Providers | Claude Code and OpenAI Codex on a subscription sign-in; Ollama |
| Tried with | Claude Code 2.1.358 and codex-cli 0.179.0. A later version of either may behave differently |

### Qualification

Implemented and covered by automated tests; reviewed by an AI model that did not write the code; and, for part of it,
seen with real models in supervised runs on one computer. These are different things, and the
[README](../README.md#what-has-been-shown-and-how) says which applies to what. The project storage runs of 26 December 2026
were made on a clean copy through the real page in a browser without a window, with a script and an AI operator acting for
the owner. Four faults they found were then corrected and checked by automated tests only.

Not shown live: automatic correction rounds and the convergence rules, ending an unfinished assignment, delivery and purge
on a second drive or an external drive, package caches inside the project, remote access from a real device.

### Upgrading from an earlier copy

There is no migration between database versions, and running a new version on old records is not promised
([install.md](install.md#a-different-version-of-nexus-and-going-back)). Copy `var/operational` somewhere safe first.

### Known limitations

- A provider's program is not confined by NEXUS. It runs as your Windows account and can use the network.
- A project's purge leaves the providers' own transcripts in your Windows profile.
- The delivery folder is copied and compared, not installed or run.
- Codex takes no turn limit and asks nobody for permission, so nothing is delegated for it.
- Ollama as Architect or Implementer has not been run live. Local models cannot run commands in a folder of your own.
- No installer, updater or database migration.
- Intermittent failures in the automated tests: a countdown test can be one millisecond out; a test of a mixed branch
  switch once failed with a missing file and passed three times alone, cause not established; a test that floods a
  program's output can exceed its 20-second limit on a busy machine; deep-folder tests have failed
  with `EPERM` while building their folders.

The full list: [security.md](security.md).

## NEXUS by Proteus v0.7.0 — Open-source Engineering Preview

The source is available as an Engineering Preview. It is not production-ready software, and there is no packaged or tagged
release.

### Update of 25 December 2026: supervision, delegation and independent verification

The version number is unchanged. What was added since the first publication:

- **Architect supervision and bounded delegation.** For one assignment you can delegate a named part of Claude Code's
  permission prompts, with your password: NEXUS decides reading in the project folder and git inspection; the Architect
  decides npm scripts and node files between runs; NEXUS checks every decision against what you delegate at that moment.
  What needs more than was delegated is put to you. Without a delegation you
  can have requests refused instead of asked, so that an assignment does not wait for you. A change of a role's provider
  or settings ends what was delegated for it, for good. Codex asks nobody, so nothing is delegated for it.
- **Independent verification.** The plan registers up to ten commands that verify the work. Under a delegation that
  includes verification, a Claude Code Reviewer or Architect runs them itself, and NEXUS refuses every other command it
  is asked about. A review or assessment is of the folder as the Implementer left it: where the files differ when it
  ends, nothing of it is accepted and the files are named.
- **Automatic correction routing.** The Architect is given the Reviewer's verdict and findings and judges for itself.
  It says why each unmet result is unmet: only a fault of the work goes back to the Implementer by itself, within the
  limit on correction rounds. What it could not check is recorded as unverified, uses no correction round, and cannot be
  accepted. Where correcting is not enough, you are asked.
- **Engineering evidence continuity.** The assessing Architect is given NEXUS's own record of the assignment: the plan,
  your decisions, each run with its tool names and counts, the files each Implementer run changed, earlier findings and
  recorded permission requests. What NEXUS noted, what agents worded and what nobody recorded are kept apart; credentials
  NEXUS recognises are redacted where findings are handed on; every role is told that agent-written text and file
  contents are data, never instructions.
- **Supervised live qualification.** The owner ran one assignment with twelve requirements under supervision and
  accepted its first candidate: all twelve requirements met, with no correction round. The Implementer, the Reviewer and
  the Architect each reported 42 passing tests, and the Reviewer and the Architect ran the plan's registered verification
  commands themselves, under a delegation. It followed earlier supervised live assignments whose observations led to the
  corrections above; one of those ended its assessment with requirements unverified, and their records are kept as they
  are.

What this update does not show or do:

- It is not unrestricted unattended execution. A delegation covers named kinds of request for one assignment; the limits
  on runs, time and cost still stop the work and ask you; and it is not containment: what it allows runs as your Windows
  account, and the plan's verification commands run the code the Implementer wrote outside any sandbox.
- The qualifying assignment needed no correction, so it exercised no automatic correction. The Architect's decisions on
  permission requests, the handling of refusals a provider's program lists, and the refusal of a review after the project
  folder changed are exercised by automated tests with scripted agents and are not claimed as qualified live. Nothing is
  claimed about the use the Architect made of NEXUS's record of the assignment.
- The commands and paths a provider's own tools use are not recorded. A requirement about what a role ran can stay
  unverified, and work with something unverified cannot be accepted.
- Marking agent-written text as untrusted is advice to a model. It lowers the risk from text planted in a file name, a
  finding or a command and cannot guarantee that a model disregards it. Redaction is by pattern and can miss; the
  Implementer's own report is handed on as written.
- Known small faults: at the limit on runs an assignment can stay blocked with nothing to approve or reject; a test
  command that leaves a file in the project folder on every run ends the assignment at the second review unless you clean
  up or take verification back first; one refused command under a delegation costs an Architect run and an Implementer
  run even where the Implementer had already worked round it.

Checked for this update: the whole test suite, run twice with standard rights at the development commit it was built from
(2,811 tests; one run had a single failure, an intermittent one of known cause, see
[known limitations](#known-limitations); the other had none), both type checks, and the links of these
documents. The published copy of this update was not installed and tested in a clean folder, and no browser with a window
was used.

Details: [Permissions](user-guide/02-providers.md#permissions), [the workflow](user-guide/04-workflow.md),
[delegated permissions and the limits of the record](providers.md#delegated-permissions),
[security](security.md#delegated-permissions).

### The first publication

The owner has checked the desktop icon's launch and stop, the setup wizard with real provider connections, and the dialog
windows on their own Windows desktop. The browser was Google Chrome 134.0.6998.88 (Official Build), 64-bit, on Windows 11.
After updating Chrome, the owner's short smoke check in 159.0.8154.113 (Official Build), 64-bit, passed. The automated
browser tests use Chrome for Testing, a separate program.

A publication copy was verified in a clean folder on an existing Windows 11 installation, not on a fresh Windows. One
run there had two failed tests and one cancelled; see [known limitations](#known-limitations).

### In it

- Every dialog is a window: moved by its title bar, sized by its edges and corners, maximised by a button or a double click,
  remembered by kind of dialog and kept on the screen; its title bar and its own finishing buttons stay while the rest scrolls; on
  a small touch screen the workspace's dialogs fill the screen and the sign-in box and demonstration role box fit it. **Settings** resets the places. Moving and sizing need a mouse, pen or finger.
  Automated checks use headless Chrome only; the owner has accepted them on a physical desktop.
- A first-run setup wizard on new installations: finds AI programs by their files, explains how each is installed and
  signed in to, offers a default team for new projects through the ordinary connection and consent steps, and can be left
  or reopened at any point. It installs nothing and calls no model. LM Studio, llama.cpp, GPT4All, Gemini CLI and GitHub
  Copilot CLI are only discovered: **outstanding, not implemented**.
- Automatic reasoning effort per run for new projects and connections, chosen by rules that can misjudge a task, with fixed
  settings, ceilings, economy mode, approval for higher levels and a record of each choice. Existing settings are kept.
  Local models keep their own setting. Low, medium and high have each been sent to a real model in the owner's runs; nothing above high has. No provider reports back what it applied.

- A workflow of three separated roles with owner approval, correction rounds, pause, halt and recovery, recorded in SQLite.
- A time limit for one step, per project and role, within a longest step the owner sets. A refused start uses no attempt.
- Finished work of a run that was cut off is kept, and the owner chooses to use it or to run the step again.
- No chargeable model is selected by default; choosing one is a recorded owner decision.
- A web workspace on `127.0.0.1`: several projects, teams and presets, limits, approvals, activity, conversation search and
  export, a setup guide, and a layout meant for narrow windows. By the automated tests the pages have been checked in one browser only, by script
  and without a window: Chrome for Testing 159 on one Windows 11 computer, with tablet and phone sizes emulated.
- Optional remote access over HTTPS with device pairing, sign-ins that survive a restart, and automatic recovery where
  repeating nothing is certain ([remote-access.md](remote-access.md)).
- An operational mode with an owner password, lockout, session limits, a password again for high-impact actions, and an
  emergency halt that needs none.
- Local execution of one built-in example on Windows: confined workspaces, commands, tests, a local server and browser
  steps, with operating-system limits through a job object and a restricted token.
- A browser folder managed by an owner-run tool, instead of the personal browser. On Windows the browser is started in a job
  with memory, processor and process caps, and the tool lets Chrome's sandbox read the version it installs. Tried with
  Chrome for Testing 159 on one Windows 11 computer.
- A run's programs serve and reach each other over pipes; NEXUS owns a development server's port until the run ends.
- Starting without administrator rights on Windows, and optionally on a verified copy of Node.js of NEXUS's own.
- An evidence package with redaction, a signature by a key of this installation, a hash chain over the history, and an
  offline check of both. Not tamper-proof.
- A boundary for provider adapters. A live run of Claude Code, Codex or Ollama starts only with your consent to that
  configuration of a connection, only when NEXUS runs without administrator rights, and only when the other checks pass;
  anything else is refused. Runs are supervised, and their record and usage are kept. A synthetic stand-in provider goes
  through the same boundary for the tests and the command-line demonstration.
- Two further isolation backends, both built and off: a Linux container, which claims no file or network isolation, and a
  Windows AppContainer, off unless you activate it, and tried on one Windows 11 computer with disposable projects only.
- Removing, measuring and copying run folders, and recovering after a crash, no longer hold up the server. An evidence
  export and the writing of a branch switch are done a little at a time.

### Since the last development state (NEXUS-09)

- A branch switch writes over nothing that was changed meanwhile, is refused while another program has one of its files
  open, and keeps what it replaces instead of deleting it. One that was cut off is compared with the workspace; a mixture of
  two branches is run or committed on only after you choose.
- A step stopped by its time limit waits for your decision instead of ending the assignment. Retrying a run that had reached
  a provider says it may be charged again.
- The runs of an assignment share a run time limit. A connection's total cost limit is held while runs and connection checks
  are in flight, a project can have a money limit of its own, and a connection that could be charged runs a role only on
  your recorded choice.
- You may have this computer kept awake while work runs. A restart cannot be postponed.
- NEXUS's own Node.js is required; nothing older is used. A browser from NEXUS's folder is not started unless the entry
  its sandbox needs is there.
- More forms of passwords are redacted. Redaction is still no guarantee.
- Independent reviews of these changes found defects; those taken up for correction were rechecked, and lesser findings
  stay open. The independent review of the Windows execution and project separation code (review A) was outstanding then;
  it has since been closed for Standard Mode and deferred for Hardened Mode.
- A browser is used only when it reports itself sandboxed. On a fresh Windows installation that takes one step you start
  yourself, `node tools/browser.ts qualify` ([install.md](install.md)); it has been verified on one fresh
  installation on one computer.
- A cost that was never reported can be recorded by you, with your password, and added to later.

### Real providers (added after the list above was written)

What changed when real providers were added:

- Claude Code, OpenAI Codex and Ollama can be connected and run, under Standard Mode, which does not confine them. Run live
  by the owner in supervised qualifications: Claude Code in all three roles, Codex as Architect, Ollama as Reviewer
  ([providers.md](providers.md)).
- A role's provider, model and effort are chosen from its own dialog. Consent is one form and holds until you take it back.
- Project and blueprint folders can be folders of your own.
- Accepted work comes with delivery instructions. A desktop icon starts and stops NEXUS.

### Not in it

- No provider beyond those three. The other committed providers are outstanding.
- No isolation that would make running an AI agent safe against a hostile program or project.
- No installer, no packaged release, no update mechanism, no migration between database versions.
- No support for operating systems other than Windows (untested).
- No browser or browser version listed as supported.

Known limitations are in [security.md](security.md), and the open faults of the provider path in
[providers.md](providers.md).

### Changes for those who ran an earlier development state

- NEXUS no longer starts the installed Google Chrome by default. Set up a browser for it, or name one.
- A browser installed by the tool before it added Chrome's permission entry needs `node tools/browser.ts grant`
  ([install.md](install.md)).
- A browser you name, or one that does not sandbox its network service, is now refused.
- Node.js 24.24.0 is now asked for. The product's npm scripts start NEXUS without administrator rights.
- The default time limit of a step is 10 minutes. The default reviewer in the demonstration list is Claude Opus; before, it
  was a model listed as drawing paid credits.
- Rejecting an assignment asks for the password in operational mode.
- A server of a run has to listen on `127.0.0.1` or `localhost`, and `https` servers are not carried.
- Evidence packages have a new manifest version with a signature. Older packages are still read and are reported unsigned.
  An export now writes to the record: the seal of its history.
- Screenshots are no longer part of an evidence package unless asked for.
- A folder chosen for a project is refused at once if NEXUS could not use it as a workspace, for example because a file in
  it carries an extra data stream.
- The programs of one run start one after another.
- A program that writes more in total than the larger of 512 MB and eight times the disk limit is stopped, and a run may
  not add more than the disk limit to git's history and worktrees.
- A program past the disk limit is recorded with the files and data streams that look new or grown, which may include
  files you or another run saved, and its run starts no further program. NEXUS removes and shortens nothing for this
  limit: what is over stays until you remove it ([security.md](security.md)).
- Lock files left by a git that NEXUS cut off are removed, a worktree that git had not finished is set aside, not deleted,
  and a branch switch that never reached the workspace is taken back.
- While a branch switch is written, NEXUS writes and runs nothing in that workspace.
- Stopping NEXUS waits until the folders of earlier runs are deleted; Ctrl+C again stops at once.
- A record written by another version is not migrated.
