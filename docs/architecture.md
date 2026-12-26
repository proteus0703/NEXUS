# Architecture

NEXUS is one Node.js process written in TypeScript that Node runs directly (no build step), with a plain JavaScript page in
your browser. It has no runtime packages: everything it loads is in this tree or in Node itself.

```
  your browser  (ui/public)
        |  HTTP on 127.0.0.1 (HTTPS from elsewhere only if you set up remote access)
  server and actions  (src/ui)          owner sign-in  (src/auth)
        |
  engine, approval broker, workflow  (src/engine.ts, src/approvals.ts, src/workflow.ts)
        |                    |
  records in SQLite          agents: a provider run (scripted ones only in the test environment)
  (src/db.ts)                        |                                                 |
                             execution host  (src/execution)              provider runner  (src/runner)
                             workspaces, permissions, processes           tool server  (src/toolserver)
                             isolation backends  (src/isolation, native)  provider adapters (src/adapters)
                             browser control  (src/browser)
  evidence export  (src/export)
```

## Parts

| Part | What it does |
|---|---|
| `src/workflow.ts` | The states of an assignment and which events move between them, and who may send each |
| `src/engine.ts` | Runs one step: prepares the request, calls the agent, checks its answer against a schema, records the outcome |
| `src/approvals.ts` | Binds each owner decision to the exact requirements and candidate it was asked about |
| `src/db.ts` | The SQLite record. State changes and their history are written together |
| `src/ui` | The server, the views it serves and the actions it accepts, delivery instructions, recovery after a stop, and the line to the desktop icon. Actions only call the engine and the services below |
| `ui/public` | The page: the workspace, the setup wizard, the provider screens and the shared dialog windows |
| `src/auth` | Owner password, sessions, lockout, and the second password entry for high-impact actions |
| `src/execution` | Disposable workspaces, what a role may do, the one place that starts processes, and the gateway that carries a run's `127.0.0.1` connections over pipes |
| `src/isolation` | What holds a started program: limits and restrictions, and what each backend really enforces |
| `src/browser` | Selecting, starting and driving a browser, and keeping it to local pages |
| `src/workspace` | Projects' teams, presets, limits and scheduling, and the demonstration provider list |
| `src/providers`, `src/capabilities`, `src/adapters` | The rules of a provider run, discovery of installed providers, the readiness checks, and the adapters for Claude Code, Codex and Ollama |
| `src/standard` | The Standard Mode statement you accept before a provider's own tools act on your computer |
| `src/effort` | Automatic reasoning effort |
| `src/runner`, `src/toolserver` | Provider runs as the product uses them, their record, and the tool server a run talks to |
| `src/setup`, `src/host` | The setup guide, and what NEXUS can tell about this computer's rights and folder permissions |
| `src/steptime.ts` | How long one step may run, per project and role, within the installation's maximum |
| `src/export` | The evidence package, its signature, the hash chain over the history, and the checks of both |
| `testkit` | Helpers of the tests, and the synthetic stand-in program of the test environment |
| `native` | Small C# programs for Windows job objects and restricted tokens, for starting NEXUS without administrator rights, for the desktop icon, for AppContainer and for credential protection, and trial and verification scripts |
| `tools` | The launcher the npm scripts use, and owner-run tools: the browser folder, the offline check of evidence, the publication candidate |

## Rules the code keeps

- In `src`, only `src/execution/process.ts` starts processes. It passes arguments as a list and uses no shell.
- What an agent answers is data. It is checked against a schema and never treated as an instruction or an approval.
- The server listens on `127.0.0.1` and accepts requests only for its own address. Without remote access, which is off unless
  you set it up ([remote-access.md](remote-access.md)), it listens nowhere else.
- A program of a run opens no TCP socket of its own, by rules its own runtime applies: a server it starts is one NEXUS
  listens for, on a port that stays NEXUS's until the run ends.
- Inputs, outputs and records are bounded in size.
- Most slow folder work (removing, measuring and copying run folders, recovery) is done aside from the thread that serves
  the page, so that stopping is answered meanwhile. Not all long work is: see [security.md](security.md).
- Tests under `test/` hold several of these rules in place (for example that no adapter module can start a process).

## Sessions and project storage

With Claude Code and Codex, NEXUS records the provider's session identifier for each role of an assignment and resumes it for
later steps, sending only what is new. A new session, given the whole record, is begun when the role's model, permissions or
project folder changed, or when the program no longer has the old one. Ollama has no sessions and is given the record each time.

A project in a folder of the owner's keeps NEXUS's working files in `.nexus` inside it (temporary files, package caches, run
folders), and its delivery folder beside them ([project storage](user-guide/09-project-storage.md)). NEXUS's own records stay
under `var/` in its own folder.

## Isolation backends

A program of a run starts only on a backend that is ready and gives every guarantee the policy asks for; there is no falling
back to a weaker one. On Windows the policy asks for the operating system's caps, write restriction and clean-up.

| Backend | State |
|---|---|
| Windows job object and restricted token | In use on Windows |
| Windows AppContainer | Built, off. Tried on one Windows 11 computer with disposable projects |
| Linux container (WSL containers) | Built, off, claims no file or network isolation; no run uses it |
| Node.js permission model | Used together with the job object; alone only on other systems |
| Dedicated Linux distribution, virtual machine | Designed, not built |

The managed browser is started through the same job helper, with caps only.

## How it is started

The npm scripts that start NEXUS, its demonstrations, its tests and the type check run `tools/launch.ts`. It uses NEXUS's
own copy of Node.js when one is installed, and for the product and demonstration scripts it starts NEXUS with a restricted
copy of the user's sign-in token, without administrator rights ([install.md](install.md)).

## The provider path

`src/providers` defines what a provider run must report, which tools it may be offered, and when a run is stopped.
`src/capabilities` decides whether a connection is ready. `src/runner` puts them into the workflow:

```
  owner --check, ask, confirm--> connections        record of connections and runs (providers.db)
  engine --step--> provider agent --> execution session  (the role's permissions, the workspace)
                        |
                        +--> supervised run --> provider program (a separate process)
                                  |                   |  asks for tools
                                  +--> tool gateway <--+  tool server on 127.0.0.1, one token per run
```

The engine sees a provider as any other agent and judges its answer the same way: nothing a provider says approves or
advances anything.

The diagram shows a run whose tools NEXUS performs: Ollama's, and the synthetic stand-in's. Claude Code and Codex are
different: NEXUS starts the vendor's own program (`src/runner/native-launcher.ts`, through `src/execution/process.ts`), which
uses its own tools under its own prompts or sandbox. NEXUS compares the workspace before and after, records what the program
reports, and does not confine it ([security.md](security.md#standard-mode-what-it-is-and-what-it-is-not)). An adapter under
`src/adapters` builds what is sent and reads what comes back; it starts no program and opens no connection itself.

The synthetic stand-in exists for automated tests and the internal test environment only ([providers.md](providers.md)).
