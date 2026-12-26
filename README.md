# NEXUS by Proteus

**An AI-powered engineering workspace where several AI models plan, build, review and deliver software together, and you stay
in charge.**

NEXUS runs on your own Windows computer and opens in your browser. An **Architect** plans the work and directs it, an
**Implementer** builds it, and an independent **Reviewer** checks it. Each role uses an AI provider you connect: **Claude
Code**, **OpenAI Codex** or a local model through **Ollama**. You approve the plan, and nothing is accepted until you accept
it.


> **Version 0.9.0 is an early release, not production-ready software.** A provider's program runs with your own rights, under
> your own sign-in to that provider, and NEXUS does not isolate it. Use it on a computer and with projects you trust, and not
> for work you cannot afford to lose. There has been no independent security audit.

![The NEXUS workspace: the three roles, the engineering control panel and the project list](docs/user-guide/images/overview.png)

*The pictures here and in the guide show the real interface with a stand-in provider and invented data.*

## Who it is for

One developer, or one technically confident owner of a small project, who wants AI agents to do the engineering while keeping
the decisions: someone who wants a second model to check the first one's work, and a record of who did what. It is not for
shared or corporate computers, sensitive data or security-critical systems.

## How it works

```mermaid
flowchart LR
    You((You)) -->|approve plan| A[Architect<br/>plans, directs, judges]
    A -->|instructions| I[Implementer<br/>builds]
    I -->|candidate| R[Reviewer<br/>checks independently]
    R -->|findings| A
    A -->|corrections| I
    A -->|ready| You
    You -->|accept| D[Delivery folder]
```

1. You describe what you want. The Architect turns it into a plan, and you approve it.
2. The Implementer builds it. The Architect tells the Reviewer what to verify, and the Reviewer checks the candidate.
3. The Architect reads the review and the record, judges every requirement, and sends corrections back by itself where the
   work is at fault, up to **five correction rounds** unless you choose otherwise.
4. You accept or reject. Accepted work is copied into a delivery folder with instructions for starting it.

## Features

**Collaboration**
- Architect-directed workflow with independent review. A role cannot approve its own work.
- **Persistent provider sessions**: with Claude Code and Codex, each role keeps one conversation for the whole assignment, so
  follow-ups and corrections carry their context. No role sees another's conversation.
- A provider, model and reasoning effort per role and per project, with a default team from a first-run setup wizard.
- Verification commands registered in the plan, which the Reviewer and Architect can run themselves.

**Running unattended**
- Work moves from role to role without you until a decision is yours.
- You can delegate a named part of Claude Code's permission prompts for one assignment.
- Where progress stalls, a limit is reached, or something cannot be verified, NEXUS stops and says why. What nobody checked
  is never recorded as passed.

**Control and recovery**
- Pause, halt, and an emergency halt that needs no password.
- After an interruption, NEXUS keeps finished work, repeats nothing that may already have run or cost you, and waits for you
  where it is not certain.
- End an assignment you will not finish; archive and restore projects.

**Your projects**
- Work in your own folders, new or existing, on any local drive, with an optional folder of requirement documents.
- NEXUS's working files stay in one `.nexus` folder inside the project.
- A delivery folder for accepted work, storage figures, and a password-confirmed **purge** of development files.
- A signed, redacted evidence package with an offline check. It is not tamper-proof.

**Interface**
- **Normal** view for conversations and decisions, **Expert** view for the stored record behind them.
- Optional remote access over HTTPS with paired devices, a narrow-screen layout, and a Windows desktop icon.

![Accepted work and how to start it](docs/user-guide/images/delivery.png)

## Providers, sign-in and billing

| Provider | Sign-in | What a run costs | Run live in the roles |
|---|---|---|---|
| Claude Code | Your Claude subscription. A run that reports an API key is stopped, though a request already sent could be charged | Your plan's allowance | Architect, Implementer, Reviewer |
| OpenAI Codex | Your ChatGPT plan only. Codex signed in with an API key is not started | Your plan's allowance | Architect, Implementer, Reviewer |
| Ollama | None for local models | No charge per use. A cloud model through a signed-in Ollama can be billed by Ollama | Reviewer |

You install and sign in to each program yourself. NEXUS asks for no provider key and stores none. Extra usage you have
switched on at a vendor can be charged. Other providers are not implemented. Details: [providers](docs/providers.md).

One assignment has run across all three, accepted by the owner on 23 December 2026:
Codex as Architect (plan and final verification), Claude Code as Implementer and Ollama as Reviewer.
Ollama has not been run live as Architect or Implementer.

![Choosing a provider, model and effort for one role](docs/user-guide/images/role-dialog.png)

## Quick start

You need Windows 11 (x64), a Node.js 24 with npm, NEXUS's own copy of Node.js 24.24.0
([how](docs/install.md#nexuss-own-copy-of-nodejs)), and at least one provider installed and signed in. NEXUS needs no
packages to run.

1. Download `NEXUS-v0.9.0-windows.zip` and its `.sha256` file from the release, and compare the checksum:
   `certutil -hashfile NEXUS-v0.9.0-windows.zip SHA256`
2. Unpack it inside your user profile.
3. Set up [NEXUS's copy of Node.js](docs/install.md#nexuss-own-copy-of-nodejs) in a `runtime` folder beside the unpacked one.
4. In the unpacked folder:

```
npm start
```

5. Copy exactly the address it prints into your browser, choose your owner password, and follow the setup wizard.

For a desktop icon, run `npm run desktop:install`. Stop NEXUS with Ctrl+C. Step by step:
[user guide](docs/user-guide/01-getting-started.md#install-step-by-step). Problems: [troubleshooting](docs/troubleshooting.md).

![A plan waiting for your approval](docs/user-guide/images/plan-approval.png)

## What has been shown, and how

Three different things can be meant by "it works". They are kept apart here.

| Feature | Automated tests | Independent review | Seen with real models |
|---|---|---|---|
| Three-role workflow, approvals, correction rounds | Yes | Yes | Yes, small projects |
| Persistent sessions, and resume after a restart | Yes | Yes | Yes: Claude Code and Codex, interrupted once on purpose |
| Delegated permissions and registered verification | Yes | Yes | One assignment, which needed no correction |
| Project storage, delivery, purge | Yes | Yes | On one internal drive. Second drive: creation and figures only. External drive: not tried |
| Automatic correction and its convergence rules | Yes | Yes | Not claimed |
| Ending an unfinished assignment | Yes | Yes | No |
| Remote access and phone layout | Emulated | Yes | No real phone or remote device |
| Isolation strong enough for an untrusted agent | **Not there** | | |

"Independent review" means review by an AI model that did not write the code, not a human security audit. "Seen with real
models" means supervised runs on one Windows 11 computer: qualifications of particular behaviour, not proof that NEXUS is
production-qualified. Details: [release notes](docs/release-notes.md).

## Security, privacy and known limitations

- **A provider's program is not confined.** It can read and change what your Windows account can, and use the network.
- Codex's read-only sandbox can read your whole disk. Claude Code also reads instruction files from folders above your
  project.
- A delegation widens what runs without you. It confines nothing.
- NEXUS has no telemetry. Your work leaves the computer through the providers you connect, under their terms.
- Claude Code and Codex keep transcripts in your Windows profile. NEXUS and its purge do not remove them.
- Records are not tamper-proof, and redaction by pattern can miss.
- Windows only. No installer, no updater, no database migration between versions.
- By the automated tests the pages have been checked in one browser only, by script and without a window. No visible window,
  other browser, real phone or tablet, or screen reader has been tried by those tests; the owner has also used NEXUS on
  their own desktop, in Google Chrome on Windows 11.
- Small faults of the pages remain: some controls are only about 20 pixels high; on a phone screen of 320x568, a waiting
  decision's **Approve** and **Reject** are below what is shown until scrolled to; and work kept from a cut-off run makes its
  project say it is waiting but is not listed under **Approvals**.
- Some automated tests fail intermittently ([release notes](docs/release-notes.md#known-limitations)).

The full list: [security and limitations](docs/security.md) · [privacy](docs/privacy.md).

## Documentation

- [User guide, illustrated](docs/user-guide/README.md)
- [Install](docs/install.md) · [Quick start](docs/quick-start.md) · [Troubleshooting](docs/troubleshooting.md) · [Remote access](docs/remote-access.md)
- [Overview](docs/overview.md) · [Architecture](docs/architecture.md) · [Providers](docs/providers.md) · [Evidence integrity](docs/integrity.md)
- [Release notes](docs/release-notes.md) · [Release checklist](docs/release-checklist.md) · [Dependencies](docs/dependencies.md) · [Demonstration](docs/demo.md)
- [Contributing](CONTRIBUTING.md) · [Reporting a security problem](SECURITY.md)

## How it was made

NEXUS is developed with the help of AI coding assistants, under its owner's direction.

## Licence

NEXUS is under the Apache License, Version 2.0, in the `LICENSE` file at the top of this tree. A copy of this tree that
has no such file grants no licence: all rights are then reserved.
