# 9. Project storage, delivery and purge

This applies to every project that works in a folder of yours, in Normal and in Expert view alike.

## Where a project lives

When you create a project you say where it goes: an existing folder of yours, or one new folder that NEXUS makes at a place you
choose, on any local drive of the computer NEXUS runs on. The free space there is shown before you create it. If that folder
or drive is not there later, NEXUS refuses to run and says so. It does not use another place instead.

## What is inside the project folder

```
<your project folder>\
  (your source, build output, repository and dependencies, where they already were)
  .nexus\
    temp\    temporary files of the providers' programs, one folder per run, removed when the run has ended
    cache\   npm, pip and Yarn download caches of those programs
    runs\    one folder per run: a copy of the project where a review needs one, browser data, private folders of NEXUS's own programs
  <Project name>_Complete\    the finished deliverable
```

NEXUS counts a folder as its own only if it made it: it records that it did, and leaves a mark in the folder (`.nexus-owned`).
The name alone means nothing. Its own two folders, at the top of the project folder, are not counted as changes to your
application; this gives no provider any permission it did not have. The storage folder carries a `.gitignore`, and the delivery
folder is listed in the repository's `.git/info/exclude` (only where `.git` is a folder inside the project), so neither shows in
`git status`. Nothing tracked and no Git setting is changed.

**If you already have a `.nexus` folder**, it stays yours: it is part of your project, is copied to the Reviewer and into the
delivery, and nothing is written into it or deleted from it. NEXUS makes `.nexus-work` instead (then `.nexus-work-2`, `-3`). If all
of those are taken it refuses to run and asks you to rename one. A folder of yours with the delivery folder's name is likewise
never written to: move it away and build the delivery again.

When NEXUS starts again after being stopped during a run, it removes that run's folder and its temporary folder. Folders it
has no record of are left alone.

In command output and evidence that NEXUS records, `.` stands for your project's root folder: the full path is not kept
there. The roles are told this with each task.

## The delivery folder

It is built when you accept the result, and only if the project folder still holds what was verified. It holds the project's
files as accepted, and a small mark, `.nexus-owned`. It does not hold the repository or installed dependencies (`.git`, `node_modules`, virtual environments):
the delivery instructions say how to install what is needed. NEXUS never replaces a file there that it did not write, or one
you have changed since. If building it fails or is interrupted, **Build the delivery folder** in Project settings does it again
without calling any model.

The files are copied and compared one by one. They are **not installed or run** from the delivery folder, so this is not proof
that the result installs or starts there. NEXUS says what it left out, and names any delivered file that refers to storage
which Purge removes.

## Seeing and recovering space

**Project settings, Storage, Show storage** measures the project folder, the delivery folder, temporary files, run folders, the
evidence NEXUS keeps, and the total of all projects with folders. A figure is marked as an estimate, or unavailable, where it
is not a measurement.

**Purge development files** is offered once every assignment of the project is accepted or rejected (an unfinished one can
be [ended](06-limits-stopping-recovery.md#ending-an-assignment-you-will-not-finish)). An assignment that failed does not count. It lists what it will
delete first, with the space each takes, and asks for your password, as for any deletion of files. It deletes only `temp`,
`cache`, `runs` and `removing` (leftovers of runs that were cut off) inside NEXUS's storage folder. If something cannot be
deleted, it says what stayed and how much was really recovered. Your files, the delivery folder, version control,
NEXUS's records and the providers' conversations stay. If it is interrupted, run it again.

![The storage figures of a project, and Purge](images/project-storage.png)

1. **Show storage**, then **Measure again**.
2. **Purge development files**.

## What NEXUS does not control

| Kept outside your project folder | Where | Who controls it |
|---|---|---|
| NEXUS's database, evidence files, and the private settings it writes for a provider run | NEXUS's own data folder | NEXUS |
| Claude Code's sign-in, settings and conversation transcripts | `.claude` in your Windows profile | Claude Code |
| Codex's sign-in, settings, session files and its database | `.codex` in your Windows profile | Codex |
| Ollama's models and logs | Ollama's own folders | Ollama |

NEXUS does not move these: doing so would break sign-in or stop a conversation from being continued. It sets the temporary and
cache variables for the programs it starts; it does not change any Windows setting. A program can still write wherever your
account allows, and a tool that ignores those variables writes where it always did.

A project that uses a folder inside NEXUS's own execution folder (made by an earlier version, or in the demonstration) keeps
its files there, and has no delivery folder or storage report.
