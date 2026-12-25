# NEXUS by Proteus

**Three AI engineering roles, one human in charge.** NEXUS is a self-hosted web application that runs a software task
through an **Architect**, an **Implementer** and an independent **Reviewer**, each on an AI provider you connect. You
approve the plan, and nothing is accepted until you accept it.


> **Version 0.7.0 is an open-source Engineering Preview: its source is available, and it is not production-ready software.**
> There is no packaged or tagged release. A provider's program runs with your own rights,
> under your own sign-in to that provider, and NEXUS does not isolate it. Use it only on a computer and with projects you
> trust, and not for work you cannot afford to lose.

![The NEXUS workspace: the three roles, the engineering control panel and the project list](docs/user-guide/images/overview.png)

*The pictures in this README and in the guide are of the real interface with a stand-in provider and invented data.*

## What problem it solves

An AI agent that writes code also tends to report that the code is right. NEXUS separates the roles and keeps the decisions
with you: one role plans, another builds, a third that did not build it checks it, a fixed engine decides what may happen
next, and every step, decision and finding is recorded.

## Key features

- **A fixed engineering workflow**: requirements, plan, your approval, implementation, independent review, a limited number
  of correction rounds, final verification, your acceptance. A role cannot approve its own work.
- **Architect supervision and bounded delegation**: for one assignment you can delegate a named part of Claude Code's
  permission prompts. NEXUS decides reading and git inspection, the Architect decides npm scripts and node files between
  runs, and every decision is checked against what you delegated. It widens what runs without you and confines nothing.
- **Independent verification**: the plan registers the commands that verify the work. The Reviewer and the Architect can
  run them themselves, and a review or assessment is not accepted if the project folder differs when it ends.
- **Automatic correction routing**: review findings, and what the Architect finds not met through a fault of the work, go
  back to the Implementer by themselves. What could not be verified is never passed, and is not sent for correction.
- **Evidence continuity**: the assessing Architect is given NEXUS's own record of the assignment, with what NEXUS noted,
  what agents worded and what nobody recorded kept apart.
- **A provider, model and reasoning effort per role and per project**, set from the role's own dialog, with a default team
  from a first-run setup wizard.
- **Persistent consent with limits**: you consent to a connection once, it holds until you take it back or change it, and
  run, time and cost limits apply.
- **Your own project folders**, new or existing, and a blueprint folder for requirement documents.
- **Control**: pause, resume, an emergency halt that needs no password, recovery after a stop, retry and archive.
- **Delivery**: for accepted work, instructions for starting it, checked by the Architect against the project.
- **Records**: a signed, redacted evidence package with an offline check. It is not tamper-proof.
- **Optional remote access** over HTTPS with device pairing, and a layout for narrow screens. A desktop icon on Windows.

## Use cases

- Small applications, scripts and pages built or changed on your own computer, with a plan you approve first.
- Changes to an existing codebase of yours, where a second model reviews what the first one wrote.
- Mixing providers, for instance one that plans, another that builds and a local model that reviews.
- Keeping a record of who was asked to do what, what they reported and what you decided.

It is not for shared or corporate computers, sensitive data or security-critical systems.

## The three-role architecture

```mermaid
flowchart LR
    You((You, the owner)) <--> UI[NEXUS in your browser]
    UI <--> Engine[NEXUS engine and records<br/>on your computer]
    Engine --> A[Architect<br/>plans and verifies]
    Engine --> I[Implementer<br/>builds]
    Engine --> R[Reviewer<br/>checks independently]
    A & I & R --> P[The provider chosen for each role]
    I --> F[(Project folder)]
```

More: [architecture](docs/architecture.md), [the engineering workflow](docs/user-guide/04-workflow.md).

![A plan waiting for the owner's approval](docs/user-guide/images/plan-approval.png)

## Providers and billing

| Provider | State | How it is paid for | Run live by the owner as |
|---|---|---|---|
| Claude Code | Integrated | Your Claude subscription. A run that reports an API key is stopped, though a request already sent could be charged | Architect, Implementer, Reviewer |
| OpenAI Codex | Integrated | Your ChatGPT plan only. Codex signed in with an API key is not started | Architect |
| Ollama | Integrated | A model on your computer, with no charge per use. A cloud model through a signed-in Ollama can be billed by Ollama | Reviewer |

NEXUS takes and stores no provider key. Runs count against your plan's allowance, and extra usage you have switched on at
a vendor can be charged. Codex has not been run live as Implementer or Reviewer, nor Ollama as Architect or Implementer.

- **Found but not supported** (the setup wizard recognises the program and cannot connect it): LM Studio, llama.cpp,
  GPT4All, Gemini CLI, GitHub Copilot CLI.
- **Planned and not built**: Google, GitHub Copilot, Azure OpenAI, DeepSeek, OpenRouter, LM Studio, a custom
  OpenAI-compatible endpoint.

Details and what has been shown: [providers](docs/providers.md).

![Choosing a provider, model and effort for one role](docs/user-guide/images/role-dialog.png)

## Installation and quick start

You need Windows (the only system tested: Windows 11, x64), npm with a Node.js 24, NEXUS's own copy of Node.js 24.24.0
([how to install it](docs/install.md#nexuss-own-copy-of-nodejs)), and at least one of the three providers, installed and
signed in by you. Running NEXUS needs no packages to be installed.

```
npm start
```

The first start builds a small launcher with the C# compiler that comes with Windows. Without its own copy of Node.js NEXUS
does not start, unless yours is 24.24.0 or later and you set `NEXUS_RUNTIME=system`: it never falls back by itself.

Copy exactly the address it prints into your browser (it carries this session's access key; a clicked link would put the
key on a command line other programs can read). Choose your owner password; on a new installation the
[setup wizard](docs/user-guide/01-getting-started.md#the-setup-wizard) then finds your providers, helps set them up and
offers a default team. Stop NEXUS with Ctrl+C.

For an icon on the desktop and in the Start menu, run `npm run desktop:install` after you have chosen your password
([desktop icon](docs/user-guide/01-getting-started.md#the-desktop-icon)). Then follow the
[step-by-step guide](docs/user-guide/01-getting-started.md#install-step-by-step).

![The delivery panel of accepted work](docs/user-guide/images/delivery.png)

## Qualification status

| Area | State |
|---|---|
| Workflow, approvals, pause, halt, recovery, step time limit | Works. Exercised by automated tests with scripted agents, and by the owner in supervised live runs |
| One assignment across three providers | Done once and accepted by the owner: Codex as Architect (plan and final verification), Claude Code as Implementer and Ollama as Reviewer. Three steps were first refused (a wrong digest from Codex, a NEXUS defect, an unapproved tool) and each was corrected |
| A supervised live assignment with delegated verification | Done once and accepted by the owner, in a supervised live assignment with twelve requirements (25 December 2026). The first candidate was accepted: all twelve requirements met, with no correction round. The Implementer, the Reviewer and the Architect each reported 42 passing tests; the Reviewer and the Architect ran the plan's registered verification commands themselves, under a delegation. Nothing needed correcting, so it exercised no automatic correction. The Architect's decisions on permission requests, the handling of refusals a provider's program lists, and the refusal of a review after the project folder changed are exercised by automated tests with scripted agents and are not claimed as qualified live; nor is anything claimed about the use the Architect made of NEXUS's record of the assignment |
| Desktop icon, setup wizard with real providers, dialog windows | Checked and accepted by the owner on their own Windows desktop, in Google Chrome 134.0.6998.88 (Official Build), 64-bit, on Windows 11. After updating Chrome, the owner's short smoke check in 159.0.8154.113 (Official Build), 64-bit, passed |
| Delivery instructions | Exercised with stand-ins only; no live model has written them |
| Remote access and phone layout | Automated and emulated tests only; not tried on a real phone or remote device |
| Windows AppContainer and Linux container backends | Built, **off**. Not used to hold a real provider |
| Isolation strong enough for an untrusted AI agent | **Not there** |
| Full test suite | Run twice with standard rights on one Windows 11 computer, at development commit `bda4768` (in the private history); later changes are to documents. Of 2,811 tests, the second run had 2,807 passed, 0 failed and 4 skipped for reasons of the computer or session. The first had **1 failure**, 2,806 passed and the same 4 skipped: a test that compares two clock readings was one millisecond out ([known limitations](#known-limitations)). The clean-folder run below is separate and older |
| Publication copy in a clean folder | On an existing Windows 11 installation, **not a fresh Windows**, with a copy built from development commit `081f1bc`. With the browser set up: 2,616 passed, 0 failed, 4 skipped. The first run, before a browser was set up, had **2 failures and 1 cancelled test** ([known limitations](#known-limitations)). These test runs kept the rights of the window they were started from, which NEXUS counts as administrator rights, unlike the run above. Nothing later, code or documents, was run this way: the update of 25 December 2026 was not installed and tested in a clean folder |
| Independent review (Review A) | Closed for Standard Mode. Deferred for Hardened Mode, with the isolation it would cover |
| Independent security audit | None: no security firm has audited NEXUS |

**By its automated tests the pages have been checked in one browser only, by script and without a window.** On one Windows 11
computer, Chrome for Testing 159 was driven through the owner's walk from the first password to the export, with simulated
agents and invented data, in windows from 1366x860 down to 1366x480 and at emulated tablet (820x1180) and phone (390x844,
320x568) sizes. The larger faults it showed were corrected, and only the corrected places were looked at again. Small ones
remain: some controls are only about 20 pixels high; in a window 480 pixels high, and on a phone screen of 320x568, a waiting
decision's **Approve** and **Reject** are below what is shown until scrolled to; and work kept from a cut-off run makes its
project say it is waiting but is not listed under **Approvals**. No visible window, other browser, real phone or tablet, or
screen reader has been tried by those tests, and keyboard use was looked at only in places; the owner's own check is in the
table above. No browser or version is listed as supported.

## Known limitations

- A provider's program is not confined: it can read and change what your Windows account can, and use the network.
- Codex's read-only sandbox can read your whole disk. That its `elevated` sandbox is what denies a write is not proven.
- A delegation is not containment and not unrestricted unattended work: what it allows runs as your Windows account, the
  plan's verification commands run the code the Implementer wrote outside any sandbox, and the limits on runs, time and
  cost still stop an assignment and ask you.
- The commands and paths a provider's own tools use are not recorded, so a requirement about what a role ran can stay
  unverified. Marking agent-written text as untrusted is advice to a model: it cannot guarantee that injected text is
  ignored.
- Local models cannot run commands in a folder of your own. Blueprint documents cannot be asked for on demand.
- Records are not tamper-proof against anyone who can change NEXUS's files, and redaction by pattern can miss.
- Windows only. No installer, update mechanism or database migration.
- **Intermittent test failures, cause unknown.** In one clean-folder run two deep-folder tests failed with `EPERM` while
  building their folders, before reaching the code they test. A third was cancelled at its 60-second limit, almost
  certainly while NEXUS's own removal code was running; that the removal is slow there cannot be ruled out. All three
  passed in both later whole runs; one `EPERM` failure recurred once when its files were run again.
- **An intermittent test failure, cause known.** A waiting permission prompt's two times are taken from two readings of
  the clock, so they can be 45,001 ms apart where 45,000 is meant, and the test that compares them then fails. It happened
  once in two whole runs. The prompt is still answered after the wait NEXUS keeps. It is not corrected.

The full list: [security and limitations](docs/security.md).

## Documentation

- [User guide, illustrated](docs/user-guide/README.md)
- [Architecture](docs/architecture.md) · [Security model and limitations](docs/security.md) · [Privacy](docs/privacy.md)
- [Install](docs/install.md) · [Quick start](docs/quick-start.md) · [Remote access](docs/remote-access.md) · [Troubleshooting](docs/troubleshooting.md)
- [Product overview](docs/overview.md) · [Providers](docs/providers.md) · [Evidence integrity](docs/integrity.md)
- [Synthetic demonstration guide](docs/demo.md) · [Dependencies](docs/dependencies.md)
- [Release notes](docs/release-notes.md) · [Release checklist](docs/release-checklist.md)
- [Contributing](CONTRIBUTING.md) · [Reporting a security problem](SECURITY.md)

## Keywords

AI coding agents · multi-agent software engineering · human-in-the-loop · AI code review · agent orchestration ·
Claude Code · OpenAI Codex · Ollama · local LLM · self-hosted · local-first · approval workflow · Windows · Node.js ·
TypeScript

## How it was made

NEXUS is developed with the help of AI coding assistants, under its owner's direction.

## Licence

NEXUS is under the Apache License, Version 2.0, in the `LICENSE` file at the top of this tree. A copy of this tree that
has no such file grants no licence: all rights are then reserved.
