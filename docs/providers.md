# Providers

NEXUS runs a role through one of three real providers, each on a connection that you make and consent to. Nothing is
simulated in the application (`npm start`): a role with no provider connection is Not configured and runs nothing, and no
script is put in its place. How to use the providers is in the [user guide](user-guide/README.md).

| Provider | How it runs | What has been shown |
|---|---|---|
| Claude Code | The vendor's own program, unmodified, as your Windows account (Standard Mode) | Run live by the owner in supervised qualifications, all passed: sign-in and a connection check, a whole assignment with a live Implementer and Reviewer, permission prompts and their time limit, the emergency halt of a running program, and a whole assignment with Claude Code in all three roles (Architect, Implementer, Reviewer), reviewed, verified against its requirements and accepted by the owner. Not yet: the model aliases |
| OpenAI Codex | The vendor's own program (`codex exec`), inside its own sandbox | Run live in supervised qualifications: as Architect by the owner (Q8), and as Implementer and Reviewer in the project storage qualification of 26 December 2026. Resume of its conversation passed after a correction |
| Ollama | A model on your computer, over Ollama's local address, given only NEXUS's file tools | Run live by the owner as **Reviewer** (Q8). Not run live as Architect or Implementer |

## Q8: one assignment, three providers

Run by the owner and accepted on 23 December 2026. One small project; it shows that this combination worked once, not that
a provider always will.

| Step | Provider |
|---|---|
| Plan | OpenAI Codex |
| Implementation | Claude Code |
| Independent review | Ollama, a model on the owner's computer |
| Final verification | OpenAI Codex |

It did not go straight through. Three steps were first refused:

| Refused | Why | What followed |
|---|---|---|
| Codex's plan | It quoted the requirements' digest with one character wrong, and NEXUS refused it, correctly | The digest is now fixed in the answer NEXUS asks for, and Codex planned again |
| Claude Code's implementation answer | A defect in NEXUS: its own answer form offered a field it then refused | The defect was fixed and the same answer was taken, without running the Implementer again |
| Codex's first final verification | Codex used a tool from the owner's Codex plugins that nobody had approved | NEXUS now starts Codex without plugins, MCP servers or subagent tools, and the verification was run again |

## What is known about Codex's sandbox

Codex's read-only sandbox can **read the whole disk**. A denied write was observed offline with the `unelevated` Windows
sandbox; that the `elevated` sandbox NEXUS selects enforces it is **not proven**. See
[security.md](security.md#codex-what-its-sandbox-holds-and-what-is-known-about-it).

A synthetic provider program of NEXUS's own (the stand-in, below) remains for automated tests and the internal test
environment. It is not offered in the application and cannot be chosen for a role there.

## Outstanding: providers that were committed to and are not built

These remain to be done. They are not cancelled. In the application each is listed as Not implemented; the internal test
environment's list shows them as simulated entries, which does not complete them.

| Provider | Committed | State | What is there today |
|---|---|---|---|
| Claude Code | yes | **Shown live by the owner** for all three roles, with permission prompts, the emergency halt and a whole accepted assignment. Open: the model aliases | A working connection |
| OpenAI Codex | yes | **Shown live in all three roles**: Architect (Q8), Implementer and Reviewer (project storage qualification, 26 December 2026, supervised) | A working connection |
| Ollama | yes | **Shown live as Reviewer only** (Q8). Open: live Architect and Implementer runs | A working connection |
| Google (Antigravity CLI; Gemini CLI for enterprise licences and paid keys) | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| GitHub Copilot (CLI and SDK) | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| Azure OpenAI | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| DeepSeek | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| OpenRouter | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| LM Studio | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |
| Custom OpenAI-compatible endpoint | yes | **Outstanding: not implemented** | Demonstration entry only, simulated |

The setup wizard finds LM Studio, llama.cpp, GPT4All, Gemini CLI and GitHub Copilot CLI by their program files alone, and
says that they cannot be connected. llama.cpp and GPT4All were not committed providers; a local runtime of either is
**outstanding** as well. Finding a file is not support.

## Which models, and how NEXUS knows of them

| Kind | What it means | Where it comes from |
|---|---|---|
| **Found** | The provider listed the model on this computer | Ollama only (`GET /api/tags`, and `POST /api/show` for the reasoning settings a model takes) |
| **Suggested** | A name from the vendor's documentation, built into NEXUS. Not a finding: NEXUS has not seen that your account offers it | Claude Code (its aliases and model names), Codex (its documented names and its own default) |
| **Typed by hand** | Any other name, typed in Expert mode. Unverified until a run | You |

Claude Code and Codex document no way to list the models of a signed-in account from their programs. Listing them through the
vendors' paid APIs would need an API key, which NEXUS does not take and does not use for a signed-in connection. So for these
two nothing is "found": what is built in is a suggestion. A model's reasoning settings and whether it runs on this computer
are taken from the definition under its own provider when a run is set up, also for a model that was found or typed.

## The internal test environment cannot authorise a real provider

In the internal test and demonstration environment (`npm run ui:providers`) the owner is a stand-in. A real provider connection can be saved and looked at
there; it cannot be consented to, authorised, checked or run. Only the owner who signed in to the application (`npm start`) can.

## Codex, as NEXUS starts it

NEXUS starts `codex exec --json` with `--sandbox read-only` (Architect, Reviewer, or a connection that names neither Command nor
Edit) or `--sandbox workspace-write` (an Implementer that may), and with the approval policy `never`. So:

- **No permission prompt of Codex's is in force**, and none reaches you. The shared Standard Mode text speaks of a provider's
  prompts; for Codex that part does not apply, and the consent form says so.
- What holds Codex is its own sandbox. NEXUS selects it and does not see, test or add to it.
- NEXUS records each thing Codex's stream reports: `ReadOnlyCommand` (a command in the read-only sandbox, which is how Codex
  reads), `Command`, `Edit`, `WebSearch`, `Mcp`. Not which command, and not what it did. A kind of thing the connection
  does not name ends the run after the fact.
- Before any task is given, NEXUS asks Codex its version and how it is signed in. If that is not the source the connection is
  approved for, nothing is started. A Codex connection is approved for a ChatGPT plan only: NEXUS makes no Codex connection
  for an API key, so Codex signed in with an API key starts nothing.
- Codex does not report which model answered, its tools, its permission mode or a cost. NEXUS records the model and mode it
  asked for as asked for, and token counts. A cost limit cannot be set on a Codex connection.

NEXUS takes no key and signs in nowhere: a vendor's program uses the sign-in you gave it yourself. It finds the providers
on your computer when it starts with `--providers` and when you press **Look for providers**: it asks Claude Code for its
version, Codex for its version and how it is signed in, and Ollama for its version and models. Claude Code's sign-in is not
checked. That calls no model. A Claude Code or Codex connection is for a subscription only and API-key authentication is
refused: Codex signed in with a key is not started, and a Claude Code run that reports a key is stopped, though a request
already sent by then could be charged.

**Where it looks.** Only on this computer's own drives: folders on a network share, a mapped drive or behind a link to one
are passed over, including a network-hosted profile. A program location you type yourself is used as it is. The vendor's
program, once started, keeps your `PATH` and reads what it reads itself; this rule is about what NEXUS looks for.

**Versions.** A provider program that updates itself keeps working: the same or a later version of the same major version
is taken up and recorded with the run. A new major version, or an older one, needs the connection saved and consented to
again. **Models.** A model NEXUS does not list can be typed in Expert mode; Ollama's models are read from Ollama.

The workspace has two screens with "provider" in their name.

| Screen | What it is | When it is there |
|---|---|---|
| **Providers** | The application (`npm start`): the providers on this computer and how each stands, your connections, their models, your consent, and which connection each role uses. In the internal test environment (`npm run ui`, `ui:execution`, `ui:providers`): a simulated catalogue, labelled as a demonstration | Always |
| **Provider runs** | The application: what ran, what it used, what you were asked, costs and diagnostics, including runs a stand-in made in an earlier version, shown as they were recorded. In the internal test environment with `--providers`: the synthetic stand-in, its connections and its runs on one screen | The application, and the test environment with `--providers` |

In the application a provider is shown in one of four states. **Available**: found on this computer by the last look,
with nothing known in the way of a run. **Disconnected**: it is there, or you have a connection to it, and it cannot be
used as it is (not signed in, signed in a way NEXUS does not run, no model to run, or gone since). Codex signed in
with an API key reads Disconnected: NEXUS runs Codex on a ChatGPT sign-in only, and the entry says how to change it. **Unavailable**: not found, not looked for yet, or a
version NEXUS does not run. **Not implemented**: planned and not built (the outstanding providers below); none can be
connected or chosen. Whether Claude Code is signed in cannot be asked without starting it, so it is seen at the first run.

In the application a role with no connection is **Not configured**. It is not played by a script: an assignment does
not start until every role has a connection, and a step whose role lost its connection is not started and uses no
attempt. A role whose connection you removed is Not configured in the same way, in the selector, the overview, the
start check and at the step.

Simulation is no part of the application. The scripted stand-ins are not listed under **Providers**, cannot be chosen for a
role and cannot be made into a connection, in Expert mode either. A role that an earlier version had set to a stand-in is
Not configured and says why (it "was set to a scripted stand-in, which NEXUS no longer runs"); the stored choice is left
as it is until you choose a provider connection for the role. What a stand-in ran earlier stays in **Provider runs** and in
exported evidence as it was recorded, named as a stand-in's, with its made-up figures marked as such: it is never shown or
counted as a real provider's run. `npm start` always has provider connections; `npm run start:providers` starts the same
thing. Projects, connections, consents, completed assignments and records made before this are kept as they were.

## The demonstration list (internal test environment)

The list, the model names, the effort levels and the billing categories are illustrative, and this section describes that list only, not the application. Each identifier begins with
`simulated/`. A "connection test" contacts nothing. The names belong to their owners; no endorsement, partnership or
compatibility is implied.

| Listed in the demonstration | Kind | Ways of connecting it imagines | Real integration |
|---|---|---|---|
| OpenAI | Cloud | Sign-in, command-line tool, API key | Not through this list. The application connects Codex |
| Anthropic | Cloud | Command-line tool, sign-in, API key | Not through this list. The application connects Claude Code |
| Google Gemini | Cloud | Sign-in, command-line tool, API key | None |
| GitHub Copilot | Cloud | Sign-in, command-line tool | None |
| Microsoft Azure OpenAI | Cloud | API key with endpoint | None |
| DeepSeek | Cloud | API key | None |
| OpenRouter | Gateway | Sign-in, API key | None |
| Ollama | Local | Local endpoint | Not through this list. The application connects Ollama |
| LM Studio | Local | Local endpoint | None |
| Custom compatible endpoint | Custom | Endpoint address | None |

## The synthetic stand-in (internal test environment and automated tests)

This section does not describe the application. The stand-in is not offered there.

A small program of NEXUS's own takes the place of a vendor's command-line agent. It calls no model: what it does is written
out in its source (`testkit/provider/synthetic-provider.ts`). It knows one tiny project, a `greet()` function, well enough
to build it with a defect, find the defect, correct it and check the correction. Its usage figures are made up and nothing
is charged.

| Command | What it does |
|---|---|
| `npm run ui:providers` | The internal test environment with local execution and the stand-in |
| `npm run demo:provider` | A command-line demonstration, without a server |

The screen command is the workspace started with `--execution --providers`, without the owner's sign-in. [demo.md](demo.md) walks through it.

### How a role uses it

- Two connections come with NEXUS: one that may list, read and write files and run tests, and one that may not write. You
  can make your own of the stand-in: a model, its reasoning setting and the tools it may ask for. Saving or removing one
  asks for your password in operational mode and takes back its approvals. You choose, per project and role, a connection
  or none. A role without one works as before. Each connection says what each role could use of it, and what it has used.
- A connection must be ready before it runs. NEXUS looks at sign-in, the model, that every tool goes through NEXUS,
  isolation, network access, the source of billing, record keeping, your approval, and permission to run live. For the
  stand-in the evidence is synthetic, and isolation and network pass only as application enforcement for a stand-in project.
- You run a check, ask to approve for 1, 7 or 31 days, and confirm what you are approving. In operational mode confirming
  asks for your password. The approval covers every value of the connection. Taking it back stops a run in flight, and so
  does its running out.
- A role whose connection is not ready waits and says why. Nothing else runs in its place, also when NEXUS is started
  without `--providers`.
- A model marked chargeable is never a default, and a connection that uses one is saved only with the charges accepted. The
  stand-in's models are not chargeable, and only the stand-in can be connected.
- The team's model choice is not used for a role with a connection; the team's availability and budget rules still apply.

### What a run may do

The provider is a separate process. It gets one run's token and asks for tools from a tool server on `127.0.0.1`. A tool is
offered only if the connection lists it and the role's permissions allow it; no browser or server tool is offered. Each
request is recorded before it is performed. An Implementer's writes and deletes are also held to the folders of the
approved plan, and NEXUS compares the workspace before and after its run. A run is given the engine's time limit, or two
minutes where it names none. The program gets its task on standard input (at most 8 MiB, then closed), an environment made
from nothing, and a settings folder of its connection's own, under `provider/config` in NEXUS's data folder, which it may
read. NEXUS puts nothing in that folder. A vendor's program that keeps its sign-in there would need to write it, which
this arrangement does not allow and no design yet solves safely.

The program is held by NEXUS and by the Node.js permission model. On Windows it also runs inside a job with a restricted
token at low integrity and nothing writable, under the memory, processor and process limits of its assignment; each run's
record says what it was held to. The job does **not** stop a program from reading files or reaching the network
([security.md](security.md)).

Runs, tool requests, token events, approvals, decisions, the connections you made and usage are kept in `providers.db`
beside the other records, and go into the evidence package. Usage is written as the program reports it, so a run cut off
keeps what it had reported. A connection can carry a limit on the total cost its runs report; once reached, nothing more
is started on it. While a connection has such a limit, a run that ended without a result (halted, failed or cut off), or
whose cost was not reported in full, also stops further runs on it, because what was spent is not known, whatever was
reported on the way. All figures are the program's own, not a bill.

A run that had finished when it was cut off keeps its result, and you choose whether to use it or to run the step again,
which a real provider might charge for again ([quick-start.md](quick-start.md)). A start refused before the program was
started uses no attempt.

### What has been shown

With the stand-in, and in this repository's tests only: a plan, the owner's approval, an implementation through NEXUS's
tools, a review that finds the planted defect, its correction, the verification and the owner's acceptance; also that a
wrong token is refused, that paths outside the workspace are refused, that a halt cancels a run in flight, and that a
Reviewer that tries to write is stopped. None of this says anything about any vendor's program.

## Reasoning effort

**Automatic** reasoning effort means NEXUS chooses the setting for each run. It is what a new project's team and a new
connection get where the model takes settings. Projects and connections that existed before keep what they had: a team
that was never saved stays on its earlier fixed settings, a connection saved without a setting is given none, and a
provider's own "auto" (Codex, Gemini, DeepSeek) is that provider's setting and is not NEXUS's Automatic. To use NEXUS's
choice there, select it and save. Changing anything else about a connection leaves its reasoning setting as it is.

No model is asked to make the choice. It is made from the step, the requirements and review findings, how often the work
has come back, and the assignment's title, plan and changes. The title, plan and changes can only raise the level.

| Work | Chosen |
|---|---|
| Reading, documentation, summaries, predefined tests, administration | low |
| Research, ordinary coding, routine debugging, integration | medium |
| Complex debugging, security, data integrity, architecture | high |
| Text NEXUS cannot judge: another language or script, or longer than it reads | high |
| Security or data work that has failed review twice | extra high, only with your approval; else high |

**The words are matched by rules, so a task can be judged wrongly.** The rules read English. A risk described in words
they do not list, or a short foreign phrase in Latin letters, can be judged routine or ordinary. Every requirement of a
project counts for every run, so one security requirement raises them all. Where it matters, name a fixed setting.

You can set a ceiling for a project and for each role, choose above which level NEXUS asks you, and turn on economy mode,
which runs ordinary work one step lower. Each project's settings show what was chosen for recent runs, why, and the usage
the program reported. In automatic mode a level a model does not take becomes the nearest one below it. If there is none,
or a fixed setting is one the model does not take, nothing is sent, the record says so and a provider run does not start.
No program reports back which setting it used, so the record says what was sent, not what was applied.

Automatic effort is not used for a model that could be charged: name a fixed setting. Whether it may be is your decision
and has not been made.

**Local models are left as you configured them**: nothing is chosen for them and no ceiling or economy setting applies.
A "local" connection (Ollama, LM Studio) whose address is not on this computer or a private network is not treated as
local, and asks for your approval as chargeable use. NEXUS judges by the address: a program at a local address that
passes requests on to a paid service cannot be detected. Enter such a service as a custom connection. Time limits,
concurrency, resource limits and the emergency halt apply to every model.

A reasoning setting is passed to Claude Code and to Codex as the vendor documents. Neither reports back which setting it used, so NEXUS records what it sent and does not claim it was applied. Low, medium and high have each been sent to a real model in the owner's runs; nothing above high has. No provider reports back what it applied. Ollama's own setting is left as configured.

## What a real provider needs before it runs

A connection of your own, and your consent to it exactly as it is: one form. It holds until you take it back with one button
or change the connection, and is kept across restarts. A consent given earlier with an end or a number of runs keeps both. A vendor's program also
needs NEXUS to run without administrator rights. Nothing else has to be run first: the start of each run is checked
against what you consented to (program version, model, tools, permission mode, how it is paid for), and a run that does
not match is ended.

## Known faults of the provider path

Found by review and open in this state of the code. They were recorded as things to correct before a real provider was
connected; real providers have since been run by the owner with them still open. Where one speaks of a job around the
provider program, it describes the stand-in: a vendor's program is not held in one.

- The emergency halt revokes a run's token at once, but can answer before the provider program has ended. That the stop was
  asked and that the run ended are recorded and shown separately.
- A program that a run starts, such as a test the provider wrote, is not held to the plan's folders. A change it makes
  outside them is found afterwards and the step is refused; it is not prevented, and nothing is undone.
- Such a program can also leave a workspace too large or too deep for NEXUS to accept afterwards.
- NEXUS cannot tell who changed a file. A change you make outside the plan's folders while a provider Implementer runs is
  recorded as the provider's. If NEXUS did not get to read a run's changes, because it stopped or the read failed, it asks
  you instead and lists the files under that run. Where the read failed because of what is in the workspace (a file name it
  refuses), what differs afterwards is still recorded as the provider's, your own changes included.
- After such an interruption, a step moved from a connection to another agent is not asked about. Another assignment's own
  changes made meanwhile can appear in the list you are asked about.
- The job around the provider program does not stop it reading your files or reaching the network. A program without the
  Node.js permission model, as a vendor's own would be, could do both.
- A Reviewer or Architect with a connection cannot review a candidate that another agent made while NEXUS ran without
  `--providers`, or that an earlier development state made. Set that role back to no connection.

## What the screen says about vendors

**Provider runs** also lists, for a few vendors, what is known about each and how it is known. "Documented" is a reading of
the vendor's documentation, with the address, made during development on one date. "Experimentally verified" is what the
supervised qualification runs showed, on the developer's computer and on small projects: it names the roles each provider
was run live in, and says which were not.

For Claude Code, two entries are narrower than their headings. Over MCP, what was seen is the program's permission
prompts, answered through NEXUS's approval tool; NEXUS's file tools are not supported for it. Its live runs reported
"none" as the source of an API key, which does not prove who is billed; NEXUS takes it as your subscription only for a
connection approved as a subscription one, with the key variables removed. Your own runs do not change the table. Google and GitHub Copilot have no adapter
and are shown as not supported.

### Delegated permissions

An owner may delegate part of Claude Code's permission prompts to NEXUS for one assignment
([Permissions](user-guide/02-providers.md#permissions)). The provider's own rules come first: what it allows by itself, such
as simple read commands in the working folder, never reaches NEXUS. A delegation may include verification: a Claude Code
Reviewer or Architect then has a shell in which NEXUS refuses every other command it is asked about, and the run is not
accepted if the candidate differs when it ends. The assessing Architect is also given NEXUS's own record of the assignment (`src/record.ts`): the plan, the owner's decisions,
each run with its tool names and counts, the files each Implementer run changed, earlier findings, recorded permission requests
and scope checks. What NEXUS noted, what agents worded (to be treated as data, never as instructions) and what nobody recorded
are kept apart. Limits of this evidence:

- Commands and paths a provider's own tools used are kept as the program reports them, not watched by NEXUS; runs of earlier
  versions have names and counts only. Which delegation held during an earlier run is not either,
  beyond the disposition of each recorded request.
- The baseline is the first Implementer run's own file list only. Where that run has none (an earlier build, or NEXUS stopped
  during it), the baseline is not recorded. After a requirements revision it is not the original folder, and says so.
- Changes outside the folder, or put back before a run ended, are not seen.
- Lists given to the Architect are cut (40 entries; text is shortened).
- Storage: each Implementer run keeps the whole list of file names that were there before it, in the database, without pruning.
  For a large existing codebase this grows with every run.
- Redaction is by pattern and can miss a secret with no recognisable shape; stored records themselves are not rewritten.

A change of a role's provider or configuration ends what was delegated for it (`endDelegations`), permanently. An
assessment's unmet result is corrected by itself only with `cause: implementation`. What the provider's program lists as refused (`permission_denials`) is kept
redacted and, under a delegation, put to the Architect; it is never allowed. Codex asks nobody, so nothing is delegated for it.

**What has been shown.** The owner ran one supervised live assignment with twelve requirements (25 December 2026) and
accepted its first candidate, with all twelve met and no correction round: the plan's registered verification commands,
and verification under a delegation by the Reviewer and the Architect, each of which, like the Implementer, reported 42
passing tests. That assignment needed no correction, so it exercised no automatic correction. The Architect's decisions
on permission requests, the handling of refusals the program lists, the refusal of a review after the folder changed, and
the ending of a delegation by a configuration change are exercised by automated tests with stand-ins, and are not claimed
as qualified against the vendor's program. Nothing is claimed about the use the Architect made of the record.

## The adapter modules

`src/adapters/claude-code`, `src/adapters/codex` and `src/adapters/ollama` build what is sent to each provider and read what
it reports. They start no program and open no connection themselves: the runner does that. The Codex and Ollama modules
were written from documentation; Q8 has since exercised some of each for real. Where the documentation is silent and no real
run has shown the answer (Codex's exit codes on failure and its building runs; Ollama's answer for a model without tool
support) the code still makes a cautious guess.


## Installing the vendor's program for Standard Mode

What follows was written for Claude Code (`claude.exe`) and holds for Codex (`codex.exe`) in the same way: the native program on the `PATH`, no script
shim, your own sign-in made in the vendor's program, ordinary rights. Ollama is not a program NEXUS starts: install and start it yourself, get a
model with `ollama pull <model>`, and NEXUS asks it on its own local address (`127.0.0.1:11434`) and nowhere else. After installing any of them,
press **Look for providers**.

NEXUS starts the provider's own program, unmodified, as your own Windows account. It looks for **`claude.exe`** (the vendor's native build) in the folders of
the `PATH` it hands the program, by full path, and then where the vendor's own installer puts it: `%USERPROFILE%\.local\bin` for Claude
Code; `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` and `%USERPROFILE%\.codex\packages\standalone\current\bin` for Codex. So a NEXUS
started from a window opened before the installation, whose `PATH` is old, still finds it, and finds it again after an update. It uses
the first one that is a real program file and is not inside the project folder (a link or junction into the project counts as inside).
NEXUS changes no environment variable and installs nothing.

To say yourself which program is run, open **Providers** and set **program location (optional)** to the full path of `claude.exe` or
`codex.exe`. Only that file is then used: if it is missing or unsuitable, NEXUS says so and runs no other. Changing it takes back your
consent to that provider's connections. A Codex that came only with another application is not looked for; name its file if you want it.

- **Not supported: batch or script shims** (`claude.cmd`, `claude.bat`, `claude.ps1`, as a package manager can leave). Starting one needs a shell, and NEXUS never
  uses a shell. If only a shim is found, NEXUS says so (`PROVIDER_UNSUPPORTED_INSTALL`) and starts nothing; install the native build instead.
- **What the lookup does not do:** it trusts your account, your `PATH` and your folders. It does not check who wrote the file or the folder, its signature or its
  version, and it cannot stop another program of yours from replacing it. That is the trusted-personal-computer model, not a defence against a hostile account.
- **The environment the program and its commands get** is an allow-list, not your whole environment: `PATH`, the profile and temporary folders, and Windows' own
  description of the computer (`ComSpec`, `PATHEXT`, `windir`, `SystemDrive`, the Program Files folders, processor count and architecture, `OS`), so that the tools
  you have installed (node, npm, git, PowerShell) are found by the provider's shell. No other variable is passed: not a key or token, not a proxy, gateway or
  certificate setting, not `NODE_OPTIONS`, not a variable that tells the provider's program which shell or settings folder to use. A tool that needs a variable
  outside the list does not get it.
- **Commands the provider runs without a rule.** The provider's own documentation says a built-in set of read-only commands (`ls`, `cat`, `grep`, `find`, `cd`,
  read-only forms of `git`, and others) "can run without a prompt" inside the working folders, and that in the `dontAsk` mode "actions that need no approval still
  run". So when a connection approves any `Bash(...)` rule, the shell exists and those read-only commands run without a rule of their own (observed in Q2:
  `git log --oneline -1`). Commands outside that set and outside your rules were denied (observed in Q2, twice). This is the provider's behaviour; NEXUS neither
  adds to it nor narrows it, and it records the tool's name only. The provider reads its rules in its own order ("deny, then ask, then allow"): a deny rule refuses a
  matching command in every mode; an ask rule makes it ask first, and in `dontAsk`, where nothing is asked, a command that would be asked about is refused; an
  allow rule cannot make an exception to a deny rule. NEXUS passes the allow rules of the connection, deny rules only for the writing tools of a role that reads,
  and no ask rule; deny and ask rules in your own provider settings stay in force. The typed disclosure (`standard-3`) says the same.
- **A changed disclosure** makes every connection saved against an earlier one not ready, and such a connection is also refused a live authorisation and a
  connection check (`RISK_NOT_ACKNOWLEDGED`), even if an approval of it is still on record: save it again, then read and accept the current text.
- **Ordinary rights only:** a live run is refused unless NEXUS is known to run without administrator rights (start it with `npm start`). Elevated, or not
  determined, is a refusal before anything starts, and it costs none of the live authorisation.
- **Ending a run:** when the program ends by itself, by your stop, by the emergency halt, by its time limit or by the output limit, NEXUS ends the whole tree and then
  looks for programs the run started that are still running (by the parent each recorded). A run is reported as ended cleanly only when none was left or each one found was ended and seen
  gone; otherwise the run is shown as "not confirmed: treat the program as possibly still running". A program that detaches itself from its parent can be missed.
