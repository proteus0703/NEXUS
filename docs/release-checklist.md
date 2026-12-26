# Release checklist

Nothing is published from the development repository itself. What goes out is a separate tree built from it, published with
a history of its own.

## Decisions the owner has to make first

- [x] The licence: Apache License 2.0.
- [x] The name: **NEXUS by Proteus**. Other projects have similar names; no exclusive right to the name and no trademark
      clearance is claimed. Technical identifiers keep the name `nexus`.
- [x] Where it is published: GitHub, `proteus0703/NEXUS`.
- [x] How security problems are reported: GitHub private vulnerability reporting, with no guaranteed response time
      ([SECURITY.md](../SECURITY.md)).
- [x] The author name and e-mail address shown on public commits: the owner's name and GitHub no-reply address.
- [x] The help of AI assistants is said openly. The public repository starts with a history of its own.
- [x] Public commit times are in UTC: make each commit with `TZ=UTC` set, and check with `git log --format=%ci` that
      every one ends in `+0000`, before anything is pushed.
- [x] Contributions: under Apache 2.0, subject to review ([CONTRIBUTING.md](../CONTRIBUTING.md)).

## Build the candidate

```
node tools/publication/build.ts --out <folder outside the repository> [--deny <file of private words>]
```

The licence is decided, so build with `--licence-confirmed`. The tool copies only tracked files on its allow list,
cuts private notes out of documents, scans the result and writes an inventory with a SHA-256 of every file. It publishes
nothing. A finding means no candidate.

- [ ] Put words only you know to be private (names of machines, people, other projects) in a file kept outside the
      repository, and pass it with `--deny`.
- [ ] No findings. Every entry in `tools/publication/exceptions.ts` has been read again.
- [ ] No line marked "still open" remains, apart from decisions you have taken and not yet removed.
- [ ] Read the file inventory. Each file is one you mean to publish.
- [ ] Look at every picture and binary file, if any: the scanner cannot read inside them.

## Check the candidate

- [ ] In a copy of the candidate placed inside your user profile, as [install.md](install.md) advises: `npm ci`,
      `npm run typecheck`, `npm test`. Without a licence, the one test that requires the licence file and field fails;
      nothing else may.
- [ ] The same in a clone made with Git for Windows' default line endings: make a new git repository of the copy, commit, and
      `git clone --config core.autocrlf=true` it.
- [ ] Skipped tests are listed and understood. A blocked test has not passed.
- [ ] The Node.js release pinned in `tools/runtime-pin.ts` is still the newest 24.x. If not, verify the newer one and move
      the pin ([install.md](install.md)).
- [ ] `npm run ui` and one assignment by hand, in a browser with a window. Write down the browser and version that were
      looked at, and bring what the documents say about the browsers checked up to date.
- [ ] On a Windows installation with no earlier NEXUS browser: a browser is refused before `node tools/browser.ts qualify`,
      qualified by it, used by `npm run demo:execution`, and `unqualify` takes the profile away again ([install.md](install.md)).
      Until this is done, the documents keep saying that it has not been.
- [ ] The documents say what this version does, and mark what is simulated or unverified.
- [ ] The in-application table under **Provider runs** of what is known about each provider says what has been run live.
- [ ] The `description` in `package.json` describes this version.
- [ ] Dependencies and their licences match [dependencies.md](dependencies.md).

## Publish (only on the owner's explicit instruction)

- [x] Start a new repository from the candidate folder. Never push the development repository, a branch of it or its `.git`
      folder: its history holds internal records.
- [x] Set the public author name and address for that repository before the first commit.
- [x] Commit, and compare the committed files with the inventory.
- [ ] Turn on the host's secret scanning if it has one.
- [ ] Turn on private vulnerability reporting, and see that the **Report a vulnerability** button is there.

### A later update

- Build a new candidate and check it as above.
- Replace the files of the publication repository with the candidate's, so that a file no longer published is removed too.
  Read the whole difference before committing.
- Commit there with `TZ=UTC` and push that one commit, without forcing: the public history is kept.
- Download the repository afresh and compare every file with the candidate's inventory.

## If something private went out

Take the repository down or make it private at once, treat any exposed secret as compromised and replace it, and remember
that copies may already exist.

## The downloadable archive

Make it from the commit of the publication repository, so that it holds what was committed and nothing else:

```
git -c core.autocrlf=false archive --format=zip --prefix=NEXUS-v<version>/ -o NEXUS-v<version>-windows.zip v<version>
certutil -hashfile NEXUS-v<version>-windows.zip SHA256
```

- [ ] Unpack it into a new folder, set up `runtime` beside it as [install.md](install.md) says, start it on a free port, and
      see the page served.
- [ ] Attach the archive and a `.sha256` file to the release.
