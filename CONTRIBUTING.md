# Contributing

Contributions are welcome under the Apache License, Version 2.0, and are subject to review: there is no promise that one
is taken. A submitted contribution is licensed as section 5 of the licence says. Ask before doing substantial work.

NEXUS is developed with the help of AI coding assistants, under its owner's direction. If a contribution of yours was made
with one, say so. Whoever submits it is responsible for it and for having the right to submit it.

## Setting up

```
npm ci
npm run verify
```

`verify` runs the type check and the tests. Some tests need Windows, git or a browser set up for NEXUS; they are skipped and
marked `BLOCKED` when it is missing. A skipped test has not passed: say so when you report a result.

To run one file:

```
node --disable-warning=ExperimentalWarning --import ./testkit/watchdog.ts --test test/workflow.test.ts
```

## How changes are made

- Write the failing test first, then the change. Do not weaken an existing assertion to make a change pass; if an assertion
  is wrong, say why.
- TypeScript that Node can run directly (only erasable syntax). No `any`, no ignored type errors.
- No runtime packages. A new development package needs a reason and a licence check.
- In `src`, only `src/execution/process.ts` starts processes, never through a shell.
- Everything that comes from outside is bounded and checked.
- Comments are short and plain, and say why.
- State claims exactly: simulated, enforced by the application, enforced by the operating system, verified or unverified.

## Never include

- Real credentials, tokens or account details, even expired ones. Test values must be obviously invented.
- Personal names, e-mail addresses, machine names or paths from your computer.
- Screenshots, databases or logs from real use.

## Pull requests

Keep them small, one purpose each. Say what was wrong, what you changed and how you tested it, including what you could not
test. Report a security problem as described in [SECURITY.md](SECURITY.md), not as an issue or pull request.
