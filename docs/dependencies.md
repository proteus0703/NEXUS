# Dependencies and licensing inventory

## Packages

NEXUS has no runtime packages. Two packages are used for the type check, and one comes with them. None of their code is in
this tree.

| Package | Version | Licence | Used for |
|---|---|---|---|
| typescript | 6.0.3 | Apache-2.0 | Type check |
| @types/node | 24.19.5 | MIT | Type check |
| undici-types (required by @types/node) | 7.24.6 | MIT | Type check |

Versions and licences are as recorded in `package-lock.json` and the packages' own files. Check them again at each release.

## Code in this tree

The source was written for this project. No third-party source file, font or library is included. The pictures in the user
guide are of NEXUS's own interface. The design of the hand-over between roles was informed by looking at other open-source
orchestration projects, used as design references: [agetor](https://github.com/alamops/agetor) (MIT),
[AgentFlow](https://github.com/robse7en/AgentFlow) (Apache-2.0) and [ordewell](https://github.com/ordewell/ordewell)
(Apache-2.0). Their code was not copied.
The owner declares that NEXUS was developed independently and that they have the right to publish it.

NEXUS was developed with the help of AI coding assistants, under its owner's direction. The public repository starts with a
history of its own, so its commits do not show which parts were written with that help. What that means for copyright
in a given country is a question for the owner and, if it matters, a lawyer.

## Programs used but not distributed

| Program | Needed for | Whose terms apply |
|---|---|---|
| Node.js, which includes SQLite and other libraries | Running NEXUS. The release a copy of NEXUS's own has to be is pinned in `tools/runtime-pin.ts` ([install.md](install.md)) | Node.js licence and those of its parts |
| npm, which comes with Node.js | Starting NEXUS through its scripts, and `npm ci` | npm's own licence |
| `gpgv` (part of Git for Windows) and `certutil` (part of Windows) | Only for checking a Node.js download by hand | Their own |
| git | Workspace history, optional | GPL-2.0, as a separate program |
| Windows and its components (the .NET Framework C# compiler, PowerShell, `taskkill`, `whoami`, `icacls`, the command shell npm uses) | Building NEXUS's launcher and helpers, local execution, process handling, looking at rights and folder permissions, the browser folder's permission entry | Your Windows licence |
| Chrome for Testing, only if you install it | Browser steps | Google's terms |

## The licence of NEXUS itself

Apache License, Version 2.0 (`LICENSE`). A copy of this tree without that file grants none.
