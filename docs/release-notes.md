# Release notes

## NEXUS by Proteus v0.7.0 — Open-source Engineering Preview

The source is available as an Engineering Preview. It is not production-ready software, and there is no packaged or tagged
release.

The owner has checked the desktop icon's launch and stop, the setup wizard with real provider connections, and the dialog
windows on their own Windows desktop. The browser was Google Chrome 134.0.6998.88 (Official Build), 64-bit, on Windows 11.
After updating Chrome, the owner's short smoke check in 159.0.8154.113 (Official Build), 64-bit, passed. The automated
browser tests use Chrome for Testing, a separate program.

A publication copy was verified in a clean folder on an existing Windows 11 installation, not on a fresh Windows. One
run there had two failed tests and one cancelled; see [known limitations](../README.md#known-limitations).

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
