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
asks for no number of runs and no end date: how much may run is set by the [limits](06-limits-stopping-recovery.md). A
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
  rules do not already allow; you have 45 seconds, and no answer is a refusal.
- **Codex asks nobody**: NEXUS starts it with its approval policy set to "never". What holds it is Codex's own sandbox,
  which NEXUS selects and does not test. **Codex can read your whole disk**: its read-only sandbox stops writing, not
  reading. See [what is and is not known about it](../providers.md#what-is-known-about-codexs-sandbox).
- **An Ollama model** has NEXUS's file tools only and cannot run programs.

Everything a provider reports doing is recorded with the run, under **Provider runs**.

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
