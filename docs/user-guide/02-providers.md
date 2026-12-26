# 2. Providers and consent

[Contents](README.md) · Previous: [Getting started](01-getting-started.md) · Next: [Projects and assignments](03-projects-and-assignments.md)

## Finding providers

On a new installation the [setup wizard](01-getting-started.md#the-setup-wizard) does this with you; everything it does can
also be done here.

NEXUS looks for providers when it starts, and **Look for providers** looks again. Looking asks Claude Code for its
version, Codex for its version and how it is signed in, and Ollama for its version and models. Claude Code's sign-in is
not checked. It calls no model and costs nothing. Network shares and mapped drives are not looked in; a program location
you type yourself is used as it is.

![The Providers screen, with what was found on this computer](images/providers.png)

1. **Refresh** reads the screen again.
2. **Program location**, if a program is installed somewhere unusual.
3. **Look for providers**.
4. **Make a connection of your own**, for rights other than a role's usual ones, or one connection shared by roles.

| Provider | What you need | How it runs |
|---|---|---|
| Claude Code | Anthropic's program (the native build), signed in by you | The vendor's program, with its own tools and permission rules |
| OpenAI Codex | OpenAI's Codex program, signed in by you with a ChatGPT plan | The vendor's program, in its own sandbox, asking nobody |
| Ollama | Ollama running, with at least one model (`ollama pull <model>`) | A model on your computer, given NEXUS's file tools |

## Configuring a role

Each role of each project is set up from its own panel. A role that says **Not configured** runs nothing, and nothing is
substituted for it.

![A new project, with its three roles not configured](images/project-created.png)

1. The Architect's configuration button.
2. The Implementer's.
3. The Reviewer's.
4. **New assignment**, for later.

![The configuration dialog of the Implementer](images/role-dialog.png)

1. **Provider**.
2. **Model**.
3. **Reasoning effort**.
4. Accept that the model uses your subscription's allowance (or is charged). A paid model is never chosen for you.
5. **Save**. NEXUS makes and names a connection for this role alone, then asks for your consent.

## Model selection and reasoning effort

![The model list, each entry saying how NEXUS knows of it](images/role-model-list.png)

NEXUS knows of a model in one of three ways and says which:

- **Found**: the provider listed it on your computer. Only Ollama can be asked this.
- **Suggested**: a name from the vendor's documentation, built into NEXUS. NEXUS has not seen that your account offers it.
  "The current one" entries are Claude Code's own aliases.
- **Typed by hand** (Expert mode): any other name the provider knows, unverified until a run.

Claude Code reports which model answered, and the run records it. Codex does not report which model answered: NEXUS records
the model it asked for.

![The reasoning effort choices](images/role-effort-list.png)

**Automatic** lets NEXUS pick the least that suits each step, within the ceilings in the project's settings. Or fix one of
the model's own settings.

## Persistent consent

A connection runs nothing until you consent to it. One form holds everything: what the connection may do, and what NEXUS
does and does not protect. Read it.

![The end of the consent form](images/consent.png)

1. Accept the risks of Standard Mode.
2. **Give consent**.

Consent holds for the connection exactly as it is, also after a restart, until you take it back or change the connection. It
asks for no number of runs and no end date: how much may run is set by the [limits](06-limits-stopping-recovery.md). Each
candidate takes two Architect runs, the instructions to the Reviewer and the assessment, so a consent that has a number of
runs is used up sooner than before. A
consent given by an earlier version keeps the end and the number of runs it was given with.

![All three roles configured](images/roles-configured.png)

1–3. Each role now shows its model, provider and reasoning setting. Roles can use different providers.

You do not need to test a provider first. In Expert mode a connection offers an optional
**Run the live check (one real call)**: it starts the provider once, may use your allowance, and is stopped by **Take back
consent** like any run.

## Permissions

A role configured from its panel gets the rights that suit it:

- **Architect and Reviewer** read and search the project and change nothing.
- **Implementer** may also change files and run the tests. A Claude Code builder asks you, in NEXUS, before anything its
  rules do not already allow; you have 45 seconds, and no answer is a refusal. To leave an assignment unattended, choose
  **Do not ask me; refuse instead** in Engineering Control: anything not approved beforehand is then refused at once, and
  you are not asked. Nothing more is allowed than before, so work that needs something else is reported as not done.
  **Ask me again** undoes it.
- **When the Architect cannot check something** (a file cannot be read, a test cannot be run), it records that as
  *unverified* with the reason, not as a fault of the work, and nothing unverified passes. No correction cycle is used, and
  the attempt is not counted: put the access right and run the assessment again, within the assignment's limits on runs,
  usage and time. The Architect says why each unmet result is unmet: only a fault of the work is corrected by itself. One
  it puts down to access or tools, cannot tell, or does not classify, stops the assignment without using a cycle. There is no way
  to accept work with something unverified.
- **Delegated permissions** let an unattended assignment get further. After the plan, Engineering Control shows the
  commands the Architect listed in it, with what each script runs, and the kinds of work you may also delegate. Delegating,
  and allowing a command later, take your password. Taking it back does not.

  | Kind of work | Who decides each request |
  |---|---|
  | Reading and searching the project folder: the Read, Grep and Glob tools, and `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `sort`, `uniq`, also piped | NEXUS |
  | `git status`, `diff`, `log`, `show`, `ls-files` | NEXUS |
  | `npm run` of a script in `package.json` | The Architect, between runs |
  | `node` on a file in the plan's paths | The Architect, between runs |
  | Verification: the Reviewer and the Architect run the plan's test commands | NEXUS |

  Once you delegate:
  - A listed command, and reading you delegated, run without asking. No model is called for them.
  - A script or node command of a kind you ticked waits. When the run ends the Architect decides, NEXUS checks each
    decision against what you delegate at that moment, and the Implementer continues with what was allowed. That is one more
    Architect run and one more Implementer run, and they count against your limits.
  - A refused command goes to the Architect between runs, who may tell the Implementer how to go on within what you
    delegated. The instruction allows nothing: each step is checked like any other.
  - What needs more than you delegated is refused while you are away and then put to you. Tick what to allow, or approve the
    retry to go on without it. What you go on without is refused from then on, until you delegate again.
  - It ends when you take it back, stop or pause work, or change the plan, requirements, provider or project folder.

  **Verification.** The plan lists up to ten commands that verify the work (`node --test <file>`, `npm test`, `npm run
  <script>`). Verification is offered where one of them could run and the Reviewer or the Architect is a Claude Code
  connection; ticked, that role is started with a shell, and NEXUS allows the listed commands and refuses every other one it
  is asked about. Claude Code also runs its own read-only commands, and whatever your Claude Code settings allow, without
  asking NEXUS. The commands run as your account, in no sandbox, and running tests runs the code the Implementer wrote.
  Codex in these roles runs commands in its own read-only sandbox, ticked or not. A change to the
  Reviewer's or the Architect's provider or its settings ends it for good, and a change to the Implementer's ends the whole
  delegation: setting things back revives nothing, you delegate again.

  **A review or assessment is of the folder as the Implementer left it.** Where the files differ when it ends, nothing of it
  is accepted, the files that differ are named, and it is done again when you retry. A test run that leaves coverage or cache
  files has to be cleaned up by you unless they are in a folder you named under [Generated files](#generated-files). A change put back before the run ends,
  or a change outside the folder, is not seen.

  **What the provider's own program refuses** (its deny rules and built-in checks) stays refused. Claude Code lists such
  refusals when a run ends; under a delegation the Architect is asked once how the work goes on without the command. Codex lists none, so its refusals appear only in the report.

  Writing files is not delegated: the connection's own Edit and Write tools do that. `grep -r` is not allowed (the Grep tool
  searches), and a command that would wait for input or names a Windows device is refused.

  **Secrets.** A file that commonly holds them (`.env`, key files, `.git`) is refused when asked for by name. That is all:
  a search over a folder, `git show`, an allowed script and the connection's own Read tool can still read it.

  **Git.** git can start programs, so NEXUS allows it only where the project folder is itself a plain repository (not a
  folder inside one, with no submodules or repository inside it), its own settings are all ones NEXUS knows to be inert, no
  attributes file names a filter or driver, and your user git settings name no program NEXUS knows of. Git's system-wide
  settings are not read, and not every way git may start a program can be foreseen. Otherwise git is put to you.

  **It is not containment.** An allowed script or file runs as your Windows account and can do anything that account can,
  and the Implementer can write or change the files it then runs. In runs that start after you delegate, NEXUS has Claude
  Code start every command in the project folder and reads paths from there. It delegates nothing where a user, project or
  managed Claude Code settings file sets otherwise; policies in the Windows registry are not read, and the folder itself is
  not observed. Every request, and what became of it, is listed under **Permission requests**. What NEXUS recognises as
  secret in it is hidden; it does not recognise every secret.
- **Codex asks nobody**: NEXUS starts it with its approval policy set to "never". What holds it is Codex's own sandbox,
  which NEXUS selects and does not test. **Codex can read your whole disk**: its read-only sandbox stops writing, not
  reading. See [what is and is not known about it](../providers.md#what-is-known-about-codexs-sandbox).
- **An Ollama model** has NEXUS's file tools only and cannot run programs.

Everything a provider reports doing is recorded with the run, under **Provider runs**.

## Generated files

Tests and builds can leave files in the project folder, and a file outside the approved plan blocks the step, ignored by
git or not. NEXUS never stops watching any folder.

- **Name folders** under **Project settings → Generated files** (for example `coverage` or `var/jobhost`). NEXUS deletes a
  file by itself only when all of this holds: it is in one of those folders, it is new in that run, it lies outside the
  plan, no file tool wrote it, and a command that ran says it writes it, by redirecting into it (`>`, `>>`, `tee`) or
  naming it as output (`--out`, `--output`, `--outfile`, `--out-file`, `--test-reporter-destination`). A file that merely
  appeared while a command ran could be anybody's, yours included, so it is kept. Most programs that build or test do not
  name their files this way: expect to delete what they leave yourself. Nothing is named by default.
- **Delete what a blocked step left.** The blocked assignment lists the files that did not exist before and appeared during its runs, with
  **Delete these files**. A file that existed before is never offered. The confirmation shows each path and the start of
  its digest, at most twenty at a time. A finished report that was refused only for those files can then be used directly
  with **Use the finished work**, without approving a retry and without doing the work again. The run stays recorded as it
  ended, and using its report is recorded as an event of its own.

Changing the folders and deleting files take your password every time, in either confirmation mode. Just before each file
is deleted NEXUS checks again that it and every folder leading to it are the same ones it examined, with no link among
them. A program still running on this computer could change something in the instant after that check; NEXUS does not
prevent it.

In a project folder of your own, the providers' programs are given `.nexus\temp` inside the project for temporary files
([project storage](09-project-storage.md)).

## What each role is handed

The Reviewer gets the report together with what is on record of how the candidate was made: the files that changed, the
permission requests, security events, the earlier findings with the Implementer's answers, and the tools the provider's
program says it used, with commands, outcomes and test counts where it reported them. A new review has to say of every
requirement whether it is met, unmet or unverified, how that was checked and where; a review without this, or whose checks
contradict its findings or verdict, is refused. Reviews recorded by earlier versions are shown as having none. The
assessing Architect gets the same record for the review too.

Two sources are kept apart. **What NEXUS recorded** it saw itself. **What the program reported** is its own account of its
own tools: NEXUS did not watch them run. A command with no reported result has none, and nothing missing shows that
something did not happen. File contents are not kept and credentials NEXUS recognises are hidden.

Every call is kept, with its command and output whole, and a handover carries all of it for the runs that made the
candidate and for its reviews, with where the project is on this computer left out. One request can only carry so much:
where the record would not fit, the longest recorded outputs are shortened in the request, each saying how much is left
out, and the record keeps the whole text. **Provider runs → Show what it did** and the evidence package hold everything
that was kept, under the same references; a provider cannot fetch from them. Runs made by earlier versions may have been
cut, or have tool names and counts only.

## Revocation

![A role with consent, and the button that takes it back](images/role-ready.png)

1. **Take back consent** needs no password. No new run starts on the connection, and every run or check in flight on it is
   told to stop. The button stays while a run is in progress, also when that operation used the last run of your consent
   (for a consent that had a number of runs). What a provider already did is not undone.

Changing what a connection does (its model, tools, limits or program location) also ends the consent and the pending
requests to run of the projects that use it. For that reason no Codex connection can be approved for an API key.

## Assigning a saved connection (advanced)

The panel button is the ordinary way. To put a connection you made yourself on a role, for instance one with a cost limit or
with other permissions, or one shared by several roles:

1. Select the project. It needs a workspace.
2. Under **Providers**, **Make a connection of your own**, save it and **Give consent**.
3. Further down, under **Which connection each role uses**, open **Advanced: assign a saved connection**.
4. For each role press the connection's name, or **Not configured** to take it off.

## Total cost limits when you reconfigure a role

A connection may carry a **total cost limit**: one allowance in all, which you authorised. When you change a role's provider,
model or effort from its panel, NEXUS does not give you that allowance twice:

- What is **left** of it moves to the role's new connection, if NEXUS made the old one, only this role uses it, nothing is
  running on it and every cost on it was reported by the provider.
- Otherwise **nothing is changed** and NEXUS says why: the connection is shared, you made it yourself, a run is in progress,
  a cost was never reported, or you recorded one by hand. Make a connection with the limit you mean, give consent and assign
  it as above.
- A provider that reports no cost (**Codex**) cannot be held to a cost limit: nothing is started on such a connection until
  you take the limit off under **Providers**.

## What differs by provider

NEXUS compares what it can learn of the provider at the start of every run with what you consented to, and ends the run on a
difference.

| | Claude Code | OpenAI Codex | Ollama |
|---|---|---|---|
| Version | reported in the run | asked before the run | asked before the run |
| How it is paid for | reported in the run | asked before the run; a different source starts nothing | local, if Ollama lists the model as on this computer |
| Model | reported in the run | **not reported** | the model Ollama listed |
| Tools | reported in the run | **not reported**: judged after each thing it does | NEXUS's own tools only |
| Permission mode | reported in the run | **not reported** | none |
