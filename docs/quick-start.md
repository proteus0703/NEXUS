# Quick start

## Starting NEXUS

```
npm start
```

This is the application: you sign in with your own password, your records are kept under `var/operational`, and each role of
a project works through a real provider (Claude Code, OpenAI Codex, Ollama) on a connection that you make and consent to.
Nothing is simulated. A role with no provider connection shows **Not configured** and runs nothing; NEXUS never puts a
script in its place. **Providers** is where connections, models, consent and roles are set up, and **Provider runs** is the
record. Claude Code and Codex have been run live in all three roles, and Ollama as Reviewer only ([providers.md](providers.md)). The
[user guide](user-guide/README.md) shows the whole workflow, with screenshots.

`npm run start:providers`, which earlier versions asked for, starts the same thing.

| Command | What it is | Records |
|---|---|---|
| `npm start` | NEXUS, as above | `var/operational` |
| `npm run ui`, `npm run ui:execution`, `npm run ui:providers` | NEXUS's internal test and demonstration environment: a stand-in owner, scripted agents and a synthetic provider program of NEXUS's own. It exists for automated tests and for [demo.md](demo.md). Nothing in it authorises real work, and a real provider cannot be consented to there | `var/ui-demo` |

On Windows these start NEXUS without administrator rights, through a launcher built on the first start
([install.md](install.md), which also says what you see when something is missing).

Each prints an address of the form `http://127.0.0.1:4780/#key=...&id=...`. Copy exactly that address into your browser (a clicked link puts its key on a command line other programs can read); the key in it belongs to the
running session. Do not share it. Started from a terminal, NEXUS opens no browser itself; To stop it, close its tabs and then press Ctrl+C. (The
[desktop icon](user-guide/01-getting-started.md#the-desktop-icon) does open one, without the key: the first sign-in is
done from a terminal.) To choose another port, give it after two dashes, as in `npm run ui -- --port 5123`: without them npm drops the option.

By the automated tests the pages have been checked in one browser only, by script and without a window, so expect faults of
layout or behaviour in yours. What the owner has checked by hand is in the [README](../README.md).

## Workspaces

A project is given a project folder. It can be a workspace NEXUS keeps itself: a folder inside NEXUS's own
execution folder, `var/operational/exec/workspaces` under `npm start` and `npm run start:providers`, and
`var/ui-demo/nexus-05/exec/workspaces` under the other two. Choose **A new, empty workspace**, or by name a folder that is
already there. Or it can be a folder of your own anywhere on the computer NEXUS runs on: **Open an existing project
folder** uses your codebase where it is, without copying or moving anything, and **A new folder at a place you choose**
makes one empty folder there. Type the full path or use **Browse**. An optional **Blueprint folder** holds your
requirement and engineering documents; it is kept apart from every project folder, and **Project settings** shows
whether it is handed to the roles in full or only in part. [The user guide](user-guide/03-projects-and-assignments.md) says what to expect in a folder of your
own; [troubleshooting.md](troubleshooting.md) lists what a project folder may not hold.

## One assignment, start to finish (the internal test environment)

This walk uses the scripted agents of the test environment, to show the workflow without a provider. For real work follow
the [user guide](user-guide/README.md): the steps are the same, and each role works through its provider connection.

1. `npm run ui`, then open the printed address. The **Setup guide** opens by itself on the first visit; close it to go on
   (afterwards it is under **Settings**).
2. **New project**: give it a name and, if you like, requirements (one per line). **Create project**.
3. **New assignment**: give it a title. **Create assignment**.
4. **Start assignment**: the simulated architect assesses the requirements.
5. A decision waits. Read it and **Approve**.
6. **Continue assignment**: the simulated implementer and reviewer take their turns.
7. The acceptance request waits. Choose **Accept, step 1 of 2**, then confirm.

The assignment is now accepted. **Expert** shows the stored record behind each panel, and **Export evidence** (in the
**Project** menu) opens a dialog that saves it as a `.zip` file.

Text you type into an agent's conversation, and files you attach, stay in the page. No agent receives them.

## Operational mode

```
npm start
```

The first time, the page asks you to choose the owner password (12 characters or more). After that you sign in with it.
It is asked for again only for what cannot be taken back: accepting a result (the second step), **rejecting an assignment**
(it is final), exporting evidence, changing the password and settling an unknown cost. Other changes are made within your
signed-in session and recorded as such. To be asked for every change, start with `npm start -- --confirm-every-change`.
You stay signed in across restarts until you sign
out, or for 30 days without use ([remote-access.md](remote-access.md), which also covers use from another device). Halting and pausing never ask for it, and **Emergency halt** works without it. Demonstration mode
has no password at all.

If you forget the password, stop NEXUS and delete `var/operational/auth.db` (with the `-wal` and `-shm` files beside it).
Your projects and records are in another file and are kept. Anyone who can delete that file can do the same, which is one
reason the folder has to be writable by you only.

## Time limit for one step

A step (one turn of one role) that runs longer than its limit is stopped. With none set, it is the longest step, below; set one in
the project's settings under **Time limit for one step**: for every role of the project, or for one role. The longest step
any project may be given is under **Limits**: 4 hours until you change it, and never more than 24. A change applies to runs
that start afterwards. It is separate from the time a single command of a run may take.

A run stopped by this limit leaves the assignment **blocked, waiting for you**. It says which limit it was and where it was
set. The stopped run used one of the step's attempts and may have been charged; retrying may be charged again. If the work
needs longer, raise the limit first, then approve the retry. A step that has used its last attempt still waits for you: each approval gives one more run.
While the stopped run has not actually ended, the retry waits for it.

## When a run was cut off

A halt, a pause, stopping NEXUS or NEXUS ending unexpectedly can cut off a run. Nothing that a halt or a pause cut off is
started again by itself. After NEXUS stopped or ended, it takes up only what it knows is safe to
([remote-access.md](remote-access.md#what-nexus-takes-up-again-by-itself)). The page
says why the work is stopped and what you can do. That a stop was asked for and that the run has ended are recorded and
shown separately; where NEXUS could not confirm that a run ended, treat its program as possibly still running.

If the agent had already finished its work, NEXUS keeps it, and the step does not run until you choose:

- **Use the finished work**: it is judged as it would have been had it arrived in time, as that same run.
- **Allow running it again (may be charged again)**: the kept work is given up. In operational mode this asks for your
  password.

Using it needs the assignment back at that step: lift a halt or pause, and answer the question about an interrupted run,
first. Finished work that is too large to keep, or that NEXUS knows of only from a provider's record, cannot be used; you
can only allow the step to run again.

A start that was refused before anything was done counts as no attempt and no run. A provider program that could not be
started is tried again a few times; any other refusal waits for you.

## Models that could cost something

No model is selected by default that the list marks as billed by use or by credits, or as of unknown billing. Choosing one,
for a role or through a preset applied to a project, is recorded as your decision, with when and by whom, and in
operational mode asks for your password. No run starts on a chargeable choice that is not recorded. That includes a choice
that became chargeable because you changed how its connection signs in, such as to an API key: the password confirmation of
that change says which roles it means, and you choose their model again. This paragraph is about the team list of the internal test environment, where every agent is scripted and nothing is
billed. In the application a role's model is the one on its provider connection, and what a run may cost is said on the
connection's consent ([providers.md](providers.md)).
