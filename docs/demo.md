# Synthetic demonstration guide

> This guide is about NEXUS's internal test and demonstration environment (`npm run ui`, `ui:execution`, `ui:providers`),
> with a stand-in owner, scripted agents and a synthetic provider program. It is not how NEXUS is used: the application
> (`npm start`) has no simulation and offers real providers only. See the [user guide](user-guide/README.md).

Everything in the demonstrations is invented: the projects, the requirements, the agents' words and the model names. No
real person, company, project or account appears, and nothing is sent anywhere.

## The workspace demonstration

The pages have been checked in one browser only, by script and without a window ([README](../README.md)): try the
demonstration yourself, in the browser you will use, before showing it to anyone.

```
npm run ui
```

It starts with a few synthetic projects, some with work already running. Things worth showing:

- The three role conversations and the control panel, and the switch between **Normal** and **Expert**.
- Approving a plan, and the two-step acceptance.
- **Emergency halt all**, then clearing it.
- The team presets, the limits and the provider list (all simulated; a "connection test" contacts nothing).
- **Setup guide**, which marks each part of NEXUS as ready, simulated, not verified, needing your approval, blocked,
  unavailable or not built.
- **Export evidence**.

`npm run ui -- --fresh` starts again with a new database.

## The command-line scenarios

```
npm run demo
```

Nine scripted scenarios run in a few seconds and print what happened: a plain success, a rejection followed by a
correction, the correction limit, malformed agent output, a restart while an approval waits, an outdated approval, a halt,
two isolated projects, and an agent that tries to accept its own work. No server is started.

## With local execution

```
npm run ui:execution
```

Create a project with a new workspace and tick **Use the built-in greeting test application**. The scripted implementer
writes a small web page, runs its tests, serves it on this computer and fills in its form in a browser; the scripted
reviewer checks it the same way. The files, commands and test results are real. The decisions about what to write are not:
they are fixed in the script.

This needs a browser set up for NEXUS ([install.md](install.md)). Without one, the implementation step is not started and
the assignment waits, saying so. The command-line form, `npm run demo:execution`, reports `BLOCKED` and exits with code 2.
It was run with Chrome for Testing 159 on one Windows 11 computer.

A package saved with **Export evidence** can be checked offline with `node tools/verify-package.ts <package.zip>`. With
nothing of your own to compare it with it says `NOT VERIFIED`, which is expected ([integrity.md](integrity.md)).

No screenshots of the demonstrations are included in this tree.

## With the synthetic provider

The stand-in is a program of NEXUS's own that takes the place of a vendor's agent. It calls no model and costs nothing; what
it writes is fixed in its source ([providers.md](providers.md)). It needs no browser.

```
npm run ui:providers
```

1. Open **Provider runs** and choose **Create the stand-in's example project**.
2. Under **What each role uses**, give the Architect and the Reviewer **Stand-in, read and check only**, and the Implementer
   **Stand-in, build and check**.
3. **New assignment**, then **Start assignment**. It waits: the connection is not ready. No run is recorded.
4. Under **Connections**, for both: **Run the check**, **Ask to approve for 1 day**, **Confirm the approval**. In operational
   mode (`npm run start:providers`) confirming asks for your password.
5. **Continue assignment**, then approve the plan.
6. **Continue assignment**: the Implementer builds with a defect, the Reviewer finds it, the Implementer corrects it, the
   Reviewer passes it and the Architect assesses it.
7. Accept, in two steps.

**Provider runs** then lists each run; **Show what it did** gives the tools it asked for and what became of them.

The command-line form needs no server:

```
npm run demo:provider
```

It runs six scripted scenarios with a synthetic owner: the whole path, a missing approval, a wrong token, a cancellation by
emergency halt, a provider that ends unexpectedly, and requests that are refused. It prints each check and writes its records
under `var/demo-provider`. A run that ends well prints `Every check passed.` Here the stand-in runs without the Windows job
it gets in the workspace.

## What a demonstration does not show

It does not show that any AI provider works with NEXUS, that a real agent can be contained, or that the software is ready
for use.
