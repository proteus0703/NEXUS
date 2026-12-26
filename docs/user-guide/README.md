# NEXUS by Proteus: user guide

NEXUS runs a software task through three roles, an **Architect**, an **Implementer** and a **Reviewer**, and keeps you, the
owner, in charge of the decisions that matter: the plan, and the final result.

## Chapters

| Chapter | What is in it |
|---|---|
| [1. Getting started](01-getting-started.md) | Introduction and architecture, prerequisites, installation, the desktop icon, first launch, signing in, the setup wizard, the interface |
| [2. Providers and consent](02-providers.md) | Finding providers, configuring roles, models and reasoning effort, consent, permissions, revocation |
| [3. Projects and assignments](03-projects-and-assignments.md) | Projects and folders, blueprint documents, assignments and revising their requirements |
| [4. The engineering workflow](04-workflow.md) | What each role does, the whole workflow, approvals, automatic progression, final acceptance |
| [5. Delivery](05-delivery.md) | What you are handed, how to open it and start it |
| [6. Limits, stopping and recovery](06-limits-stopping-recovery.md) | Consumption, pause and halt, interrupted runs, retry, history, archive and restore |
| [7. Remote access and mobile](07-remote-and-mobile.md) | Another device, a phone-sized screen |
| [8. Troubleshooting and boundaries](08-troubleshooting.md) | Problems, security boundaries, what is not there |
| [9. Project storage, delivery and purge](09-project-storage.md) | Where a project's files go, the delivery folder, storage use, purge, what providers keep elsewhere |

## About the pictures

They are pictures of the real interface, taken by [`tools/guide-screenshots.ts`](../../tools/guide-screenshots.ts) in Chrome
for Testing on a throwaway NEXUS with an invented owner and invented projects. The numbers on a picture match the numbered
steps under it. Folder paths in them are demonstration ones (`C:\NEXUS-demo`): the tool replaces the real ones on the page before each
picture.

**The provider in the pictures is a stand-in.** Nothing was sent to a model, no vendor's program was started, and what the
pictures show about installed providers (a Claude Code version, one Ollama model, no Codex) is invented too. The words the
three roles "say" in them are the stand-in's. They show what the screens look like, not what a model produces or what it
costs.

## What has been run for real

- **On a real desktop**, checked and accepted by the owner: starting and stopping NEXUS from the desktop icon, the four
  stages of the setup wizard with real provider connections, and moving, sizing and maximising the dialogs. The browser
  was Google Chrome 134.0.6998.88 (Official Build), 64-bit, on Windows 11. After updating
  Chrome, the owner's short smoke check in 159.0.8154.113 (Official Build), 64-bit, passed. It says nothing about other
  computers, browsers, versions or phones. The automated browser tests use Chrome for Testing, a separate program.

- **Claude Code**: run live by the owner in supervised qualifications (all passed): sign-in and a connection check, a whole
  assignment with a live Implementer and Reviewer, permission prompts and their time limit, the emergency halt of a running
  program, and a whole assignment with Claude Code in all three roles, reviewed, verified against its requirements and
  accepted by the owner. Not yet shown: the model aliases.
- **One assignment across three providers** (the last qualification, Q8, accepted by the owner on 23 December 2026):
  **Codex** as Architect (the plan and the final verification), **Claude Code** as Implementer and **Ollama** as Reviewer.
  It did not go straight through. Three steps were first refused: Codex's plan (a wrong requirements digest), the
  implementation (a defect of NEXUS) and the first final verification (Codex used a tool nobody had approved). Each was
  corrected. Details in [providers.md](../providers.md#q8-one-assignment-three-providers).
- **One assignment with delegated verification** (accepted by the owner on 25 December 2026): twelve requirements, all
  met by the first candidate, with no correction round. The Implementer, the Reviewer and the Architect each reported 42
  passing tests, and the Reviewer and the Architect ran the plan's verification commands themselves, under a
  [delegation](02-providers.md#permissions). It needed no correction, so it shows nothing about automatic correction, and
  the Architect's decisions on permission requests are not claimed as shown live.
- **Sessions, project storage, delivery and purge** (26 December 2026, supervised, through the real page in a browser without
  a window): Claude Code and Codex as Implementer and Reviewer on two small projects, a run interrupted on purpose and each
  role's conversation continued after the restart, delivery accepted and development files purged on one internal drive. On a
  second drive only creation and storage figures were tried, and no external drive. **Open application** and **Open project
  folder** have not been tried on a real desktop.
- **Not run live**: Ollama as Architect or Implementer. Read [providers.md](../providers.md) before you rely on a provider.
- Other providers (Google, GitHub Copilot, Azure OpenAI, DeepSeek, OpenRouter, LM Studio, a custom endpoint) are **not
  implemented**. They are listed as such and cannot be chosen.
