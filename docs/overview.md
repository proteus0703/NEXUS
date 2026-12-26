# Product overview

## The problem NEXUS is about

Letting AI agents change software is only reasonable if a person stays in charge: decides what is to be built, sees who did
what, has the work checked by someone other than its author, and can stop all agent work at once. NEXUS is the part that holds
those rules. It does not supply the intelligence: that comes from the providers you connect.

## Roles

| Role | What it may do at most |
|---|---|
| Architect | Plan, direct and judge the work. Read the project; change nothing |
| Implementer | Read and write the workspace, run development tools, use the browser |
| Reviewer | Check the work independently; change nothing |
| Owner (you) | Approve or reject the plan and the result, pause, halt, resume |

A project's settings can take permissions away from a role. They cannot add any. With a real provider the role works
through that provider's own program ([Standard Mode](#prototype-not-production)); where you delegate verification, a
Claude Code Reviewer or Architect also runs the plan's test commands.

## The path of an assignment

1. The architect plans from the requirements. The owner approves.
2. The implementer does the work and reports on each requirement.
3. The architect says what is to be verified, and the reviewer checks the candidate independently.
4. The architect reads the review and NEXUS's own record, judges every requirement, and sends corrections to the implementer
   where the work is at fault. Correction rounds stop at five unless the owner chooses otherwise. What could not be checked is
   recorded as unverified and is never passed.
5. The owner accepts or rejects. Accepting takes two separate steps. Accepted work is copied into a delivery folder.

With Claude Code and Codex each role keeps one conversation of the provider's own for the assignment.

An assignment can also be paused, blocked, failed, interrupted, halted or rejected. Each of those is a recorded state, and
leaving it takes an owner decision where one is needed. An agent cannot accept its own work: an answer that claims to is
refused.

## What the owner gets

- Several projects side by side, each with its own team, limits and records.
- A conversation view of each role (**Normal**), and an **Expert** view of the stored record behind it.
- Projects in your own folders, with a delivery folder, storage figures and a password-confirmed purge
  ([project storage](user-guide/09-project-storage.md)).
- A queue of the decisions that are waiting.
- An emergency halt that stops work in every project and needs no password.
- A time limit for one step, per project and role, within a longest step the owner sets.
- A setup wizard on a new installation, and a model and reasoning effort chosen per project and role.
- For one assignment, the choice to delegate a named part of Claude Code's permission prompts, so that it gets further
  without you: NEXUS and the Architect decide within what you delegated, and anything more is put to you. It is not
  containment ([Permissions](user-guide/02-providers.md#permissions)).
- Verification commands registered in the plan, which the Reviewer and the Architect can run themselves.
- For accepted work, instructions for starting the application, which the Architect checks against the project
  ([user guide](user-guide/05-delivery.md)).
- A desktop icon on Windows, and optional remote access over HTTPS ([remote-access.md](remote-access.md)).
- When a run was cut off after its work was finished, the choice to use that work or to run the step again.
- No model that could cost something is chosen by default; choosing one is recorded as the owner's decision.
- An evidence package (a `.zip` file) of a project or an assignment, signed with a key of this installation, with a command
  that checks it offline ([integrity.md](integrity.md)).

## Prototype, not production

Three providers can be connected: Claude Code, OpenAI Codex and Ollama. Each has been run live in supervised
qualifications, Ollama as Reviewer only, and only on small projects ([providers.md](providers.md)). One supervised live assignment
with delegated verification has been accepted by the owner, with no correction needed
([release notes](release-notes.md)). The other providers NEXUS was committed to are not built.

A real provider runs under **Standard Mode**: its own program, with its own tools, as your Windows account. NEXUS records and
gates the work; it does not confine the program. It is meant for one person, on a computer and with projects they trust.
There has been no independent security audit. This is an early release, not
production-ready software. There is no installer: a release is an archive of the source.

See [security.md](security.md) for what is and is not enforced.
