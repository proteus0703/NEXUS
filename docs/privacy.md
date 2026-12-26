# Privacy and credentials

## What leaves your computer

NEXUS has no telemetry, no update check and no online account. While it runs it serves a page on `127.0.0.1` (and, only if
you set up [remote access](remote-access.md), over HTTPS to your other devices), and for some runs a tool server on
`127.0.0.1`. NEXUS itself contacts Ollama on its local address and no other computer.

**Your work does leave your computer through the providers you connect.** A Claude Code or Codex run sends the task, the
requirements and whatever the program reads to its vendor, under your own account and that vendor's terms, and the program
has unrestricted network access. Codex's read-only sandbox can read your whole disk, not only the project. An Ollama model
runs on your computer; an Ollama signed in to its cloud service can send what it is given there.

Some things you may run yourself also download:

- `npm ci`, which fetches the two development packages from the npm registry.
- `node tools/browser.ts install`, which fetches a browser from Google after your approval.
- Pulling an image for the optional Linux backend, which you do with `wslc` yourself. NEXUS does not pull it.

Those parties see what any download shows them, such as your network address.

`node tools/browser.ts qualify`, which you start yourself on Windows, runs that browser once with your own user folders, on a
blank page behind NEXUS's closed gate ([install.md](install.md)).

The browser NEXUS drives is pointed at a gate that lets it reach the run's own local servers only. The gate covers what
goes through the browser's proxy setting; features of the browser that open connections of their own are switched off by
name. In testing with Chrome for Testing 159, calls it made to a search engine on its own were refused by the gate and then
switched off, and its search for devices on the local network went past the gate until that feature was switched off. This
was not a full study, and another version may have others.

## What is kept, and where

NEXUS's records are in its own folder, under `var/`:

- Project names, requirements, assignments, agents' reports, review findings, decisions and a history of state changes.
- In operational mode, a salted hash of the owner password, the session records, the paired devices and a list of security
  events. Your browser keeps the sign-in (or a paired device's credential), the identity by which it recognises this NEXUS
  and which assignment was open. Choices about the screen, such as where you put dialog windows, are kept by NEXUS.
- Records of commands and browser actions, their output, and screenshots of the pages NEXUS opened.
- Workspaces with the files the agents' scripts wrote, and their git history under an invented author.
- The finished answer of a run that was cut off, until you use it or give it up.
- The key that signs evidence packages (`evidence-signing.key`), and in the database a chain of hashes over its history.
- A settings folder per connection, which NEXUS makes empty.
- In `providers.db`: checks and approvals of connections, each provider run, the tools it asked for and
  on which path (of each request's content, only a hash), when its token was issued, refused and revoked, and the usage it
  reported.
- With the desktop icon, `var/desktop`: the program behind the icon, its start options and its log.
- Branch switches keep the files they replaced, under `exec/switch-kept`.

- In your own project folder: `.nexus` (temporary files, caches, run folders) and the delivery folder.

Claude Code and Codex also keep transcripts of each run in your Windows profile (`.claude`, `.codex`). NEXUS does not remove
them, and neither does a project's purge.

These are not encrypted. Deleting NEXUS's folder deletes what is in it, and nothing outside it. What you type into an agent conversation is not stored.

## Credentials

- NEXUS asks for no provider credential, and no part of its interface accepts one. Text that looks like a credential is
  refused in names, titles and requirements. That check works by pattern and can miss.
- A provider run gets a token of its own, good for that run only. It is given to the provider program and written nowhere.
- A store for credentials, protected by Windows' data protection, is implemented but disabled: NEXUS refuses to create it
  until isolation that keeps agent programs from reading it has been verified. Such protection would not stop another program
  running as your own Windows user.
- A provider's sign-in is kept by the provider's own program in your user profile. NEXUS does not read, copy or store it.
- NEXUS reads no password store, browser profile, cookie or token of yours. By default it does not start the browser you
  browse with, and if you tell it to, it gives that program a new, empty profile.

Do not put secrets into requirements, project names or workspaces.

## Sharing an evidence package

It is made for you to hand on, so read it first. Secrets, paths and user names are removed by pattern, long text is cut and
screenshots are left out unless you tick them. NEXUS cannot check or clean a picture. Cleaning by pattern can miss
([security.md](security.md)). Your own words in requirements and titles stay as you wrote them. The package also says which
rights NEXUS had and which Node.js it ran on when it was made, and names the public half of the signing key, which is the
same for every package of this installation.
