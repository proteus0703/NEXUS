# Security model and limitations

NEXUS is a prototype. Read this before relying on anything it appears to protect.

## What it is meant to protect

- The owner's authority: only the owner approves a plan, accepts a result or lifts a halt.
- The record: what was asked, done, found and decided.
- The rest of your computer, from the programs NEXUS runs. This goal is only partly met.

It assumes one owner, one computer and one Windows account. It is not a multi-user service and must not be exposed to a
network.

## The local web server

- Listens on `127.0.0.1` only, unless you switch remote access on ([remote-access.md](remote-access.md)). Remote requests are
  HTTPS only, and can do nothing but load the page until the device is paired with a code made on the host.
- Every start makes a new access key, carried in the address it prints. On the host a request needs that key or a live sign-in
  made on the host; a remote request needs a paired device, and never the key. Requests also have to name the server's own host and
  origin, send JSON within a size limit, and no other site may read the answers (no cross-origin access, a strict content
  security policy).
- In operational mode you also sign in. The password is kept as a salted scrypt hash. Wrong passwords lead to a growing
  lockout. High-impact actions ask for the password again, rejecting an assignment and running again a step whose finished
  work is kept among them. That confirmation is good once, for one minute, for that one request: if the request or what it
  acts on has changed, it is asked again.
- Stopping work never asks for the password. The emergency halt also works when you are signed out or locked out.
- Copy the printed address into the browser rather than clicking it. A clicked terminal link is passed to the browser on its
  command line, key included, where other programs on this computer can read it.
- So whoever has the address with the access key can, without the password, halt all work and try passwords, which can lock
  you out for a while; before an owner is registered they can register as the owner. They can also see whether an owner is
  registered, and nothing else of yours without signing in.
- In demonstration mode there is no password. Its owner is a stand-in and its approvals authorise nothing.

- A sign-in lasts until you sign out or it goes unused for 30 days (7 days, and 30 at most, on a remote device). The browser
  keeps it across restarts: whoever can use that browser is signed in.

These are NEXUS's own checks. Another program running as your Windows user can read NEXUS's files, change its source, or
read your browser's memory. NEXUS does not defend against that.

## Another program on NEXUS's port

While NEXUS is not running, or the moment it stops, another program of this computer can listen on its port and answer at the
address your browser knows. **Close NEXUS's tabs before you stop it**, and do not open its address while it is not running.

**A tab that is already open gives such a program nothing of your sign-in.** The page never sends the access key, your
session, a paired device's token or anything you type as it is. It seals them to a public key that belongs to this
installation, which the browser learned from the address NEXUS printed (`&id=...`; on another computer, over HTTPS, the
first time it connected) and keeps. Only the NEXUS holding the private half (`var/operational/server-identity.key`) can open
a request or answer it, and only for the address it serves, so a relay from another port is not believed. NEXUS's answers
are sealed too: a program that passes them on, for instance from the same port on `[::1]` while you use the name
`localhost`, reads no new session or device token. A request cannot be used twice. Where this cannot be established the page
shows a warning, sends nothing secret, keeps trying, and does not reload itself. After a genuine restart it carries on by
itself; an action that was in hand is not sent again. Starting the sealed connection needs no sign-in and leaves nothing
behind on the server, so a program that starts very many of them does not stand in the way of yours, or of **Emergency halt**.

Over plain HTTP the open page also sends no browser credentials with its requests, so the browser takes no instruction
from an answer's headers: a program on the port cannot have it forget what it keeps (`Clear-Site-Data`). Over HTTPS the
certificate says who answers, and cookies of a proxy in front are still sent.

### Plain HTTP on this computer: what remains

On the computer NEXUS runs on, the page travels over plain HTTP, and a browser trusts an address, not a program. The sealing
protects a tab that is **already loaded** from NEXUS. It cannot protect what loads the page:

- A page **loaded** from the port while another program holds it is that program's own page. It can read everything the
  browser keeps for the address, the sign-in and NEXUS's identity included, and can ask for your password. That happens if
  you reload, open a bookmark or a new tab, or the browser restores or reloads a tab by itself, as some do after a restart
  or for tabs long unused.
- Such a page can also leave something behind in the browser, such as a service worker, that goes on answering for the
  address after NEXUS is back.
- Use the address with `127.0.0.1`, as NEXUS prints it, not `localhost`: NEXUS listens on `127.0.0.1` only, so another
  program can hold the same port under the other address that `localhost` also means.
- What is sealed is the sign-in, what you type and what NEXUS answers. Which pages and records are asked for (the request's
  path, with its identifiers, and some headers) can be read by whatever carries the request.

### The first visit, safely

Before the first visit the browser holds nothing that says which program is NEXUS: it takes the identity from the address
you give it, and whatever page answers there is the one that asks you to choose a password. **The sealing described above
does not protect this first use.** If another program holds the port at that moment, it can show a page of its own and read
what you type. To register:

1. Close every tab of `127.0.0.1` on that port.
2. Start NEXUS from a terminal (`npm start`). Go on only if it says it is listening; if it says the port is taken, stop and
   find out what holds it.
3. Copy the whole address that terminal printed, `#key=...&id=...` included, and paste it into a new browser window. Do not
   use a bookmark, the history, or an address from anywhere else, and keep that NEXUS running.
4. Choose a password you use nowhere else.

This narrows the risk; it does not prove who served the page, since a program running as your Windows user could still
interfere. If anything looked wrong, follow the steps below. Another device over HTTPS is different: there the certificate
says who answers.

**If an impostor's page may have been shown** (a page at the address looked wrong, NEXUS reported the port taken by a
program you do not know, or you opened the address while NEXUS was stopped and something answered), do these **in this
order**. Clearing the browser while the other program is still on the port lets it put back what you removed.

1. Do not type your password there. **Close every tab and window of the address**, NEXUS's and the other page's.
2. **Stop the other program.** Do not open the address again until step 4. If you cannot tell which program holds the
   port, restart the computer, and do not let the browser restore its tabs.
3. **Clear the browser's site data** for the address (in Chrome or Edge: Settings, Privacy and security, the data sites
   keep; remove `127.0.0.1`). Do it from the settings page, not from a tab of the address. This removes the kept sign-in,
   the identity and anything the other page left behind.
4. Start NEXUS from a terminal and open the address it prints.
5. Choose **Sign out everywhere**, remove the paired devices and pair them again, and change your password if you typed it
   into that page.

It also does not cover a program that can read NEXUS's data folder or your browser's profile: it can take the identity key
or the sign-in directly.

### Replacing the identity a browser keeps

An address never replaces the identity a browser already keeps: a link or a redirect could carry another program's. An
address with a different `&id=` is not used at all, and the page says so. If NEXUS's identity really is new, because you
reinstalled it or replaced its data folder: **close every tab of the address**, make sure nothing but your NEXUS can be
answering there (if you are not sure the change was yours, follow the steps for an impostor above instead), **then clear
the browser's site data** for it and open the address NEXUS prints (a paired device: the same on the device, then pair
again). Nothing but that clearing replaces it.

A sign-in this computer's browser kept from before it held any identity is not sent to anything: the page drops it, and you
sign in once more.

A paired device that was already paired when this was introduced takes the identity over HTTPS at its next visit. Behind a
proxy that trust is the proxy's: whatever the proxy forwards to at that moment is what is remembered.

## Running programs

Besides the providers' own programs (below), NEXUS runs its own fixed scripts, the tests and the local server of the
example they write and, in the internal test environment, a synthetic provider program of its own. A role's permissions (read or write, which tools, browser or not)
are checked by NEXUS before it acts.

For the programs a run starts (scripts, tests, servers), who enforces what:

| Guarantee | Windows job object and restricted token | Node.js permission model |
|---|---|---|
| Writing outside the allowed folders | Operating system, except other folders marked as low integrity | Inside the program |
| Extra privileges | Operating system (removed) | Not enforced |
| Memory, processor time, number of processes | Operating system | Memory and processor: not enforced |
| Ending child processes | Operating system | NEXUS |
| Reading files | Inside the program | Inside the program |
| Network | Inside the program: no connection out and no TCP listener | Inside the program: no connection out and no TCP listener |
| Run time, output size, disk use | Checked by NEXUS | Checked by NEXUS |

"Inside the program" means a restriction the program's own runtime applies. It stops mistakes and ordinary code. It is not a
boundary against a program that sets out to get past it. On Windows NEXUS uses both together for these programs and does
not run them if the operating-system part cannot be set up.

**Servers and `127.0.0.1`.** A program of a run opens no TCP socket of its own. When it listens or connects on
`127.0.0.1`, that goes over two pipes NEXUS gave it at its start, and NEXUS decides where it goes: to a server of the same
run, or nowhere. For a development server NEXUS itself listens on `127.0.0.1` and passes each connection on, so the address
the browser is given belongs to NEXUS until the run ends: a server that stops, or lets its port go, leaves nothing for
another program to take over. NEXUS does not read what it passes on, limits the number of connections and how much is on
its way on each, and ends a program that does not keep to the pipes' rules. A server has to listen on `127.0.0.1` or
`localhost` by name (listening without a host name is refused), on a port of 1024 or above, and one that does its own TLS
(`https`) is not carried. A
program that gets past the in-program rules can still open sockets of its own; NEXUS sends no browser to them.

**The stand-in provider program is not held as in this table.** It runs under the Node.js permission model, with NEXUS's own
guards for files and the network loaded into it, and on Windows also inside a job that limits less than the table's (see
**Provider runs** below). The programs it asks NEXUS to run, such as tests, are held as in the table.

## Stronger isolation: built, switched off

Neither of these is in use unless you make it so.

**Windows AppContainer.** It gives every program of a run an identity of its own, access to that run's folders only and no
network. Using it needs the owner's written activation (see [install.md](install.md)). Once activated it tries hostile
programs first and is not offered if a trial fails, and it makes no identity while NEXUS holds administrator rights or
another account can change NEXUS's files. A development server in it is reached through NEXUS as described above, which
needs no network in the sandbox.

It has been tried on one Windows 11 computer (Node.js 24.24.0), without administrator rights, on disposable projects made
for the purpose, and switched off again. There, its programs could not read or write another project's or run's folders,
NEXUS's records or the test's stored secret; a reviewer's program could not change what it reviewed; no connection to the
internet, to a private address, to this computer's own ports or to a named pipe was made, and no internet name was
resolved; the job's memory, processor, process, time and output limits held; a halt ended every program; and identities
and access entries were removed, also after NEXUS or its helper was killed part way. That is evidence for that computer
only. What it does not do:

- A program in it can still read what Windows lets every AppContainer read, such as the Windows folder.
- The programs of one run share that run's folders.
- Sending a UDP datagram can report success to the program. None was seen to leave the computer's network adapters.
- A `.js` file of a project with no `package.json` at the top of its workspace does not start: Node.js looks for one in
  the folders above, which the program may not read. `.cjs` files are not affected. Give such a project a `package.json` of its own; no wider access is granted for it.

**Linux container (WSL containers).** It can run one program in a new container and take the changed files back. It claims
**no file isolation and no network isolation**, and no memory, processor or process limit: only run time, output size and
clean-up, which NEXUS enforces itself. It asks the container engine for no network and no extra rights, but Microsoft does
not describe WSL containers as a security boundary, and no command of this backend has been run against the real engine.
Even activated, no run uses it, because NEXUS requires operating-system guarantees of a run that it does not give.

A dedicated Linux distribution and a virtual machine are designs only; neither is built.

## Provider runs

There are two kinds. **A real provider** (Claude Code, Codex, Ollama) runs under [Standard Mode](#standard-mode-what-it-is-and-what-it-is-not):
Claude Code and Codex are the vendors' own programs, with their own tools, as your Windows account, and NEXUS does not
confine them; an Ollama model is given only file tools that NEXUS itself performs. Everything in the rest of this section
describes **the synthetic stand-in** of the internal test environment and automated tests
([providers.md](providers.md)), which calls no model.

A stand-in run reaches NEXUS through a tool server that listens on `127.0.0.1` only, with a token made for that one run. The
token is revoked when the run ends, at its time limit, when your approval runs out or is taken back, at a halt or a pause,
or when the provider breaks a rule of the run,
such as asking for a tool it was not offered. NEXUS records each request before it performs it. These are NEXUS's own
controls, not an operating-system boundary. On Windows the program also runs inside a job with a restricted token at low
integrity and nothing writable: that stops writes, administrator rights and runaway resource use. It does not stop reading
files or reaching the network, and the AppContainer backend cannot hold this program, because it allows no network at all
and the program has to reach NEXUS's tool server.

## The browser

NEXUS starts a browser that was set up for it, with a fresh profile. The browser installed for your own use is started only
if you say so (`NEXUS_BROWSER_BACKEND=installed`); NEXUS recognises one by its usual location, so do not name one that is
installed elsewhere. The browser is given a local gate as its proxy, which forwards only to the run's own local servers.
The gate covers what uses the browser's proxy setting; features of the browser that open connections of their own are
switched off by name, and one that is not known here would get past it. NEXUS passes no option that weakens the browser's
own sandbox. These are NEXUS's controls, not a firewall rule.

On Windows, Chrome runs its network service without a sandbox if the browser's folder lacks an entry that lets the sandbox
read it. NEXUS's browser tool adds that entry when it installs a version, and before it starts a browser from its own
folder it checks that the folder and everything in it can be read that way; a folder that fails the check, or that is
reached through or holds a folder link, is not started ([install.md](install.md)). These are preconditions and do not by
themselves show that the sandbox stands: Chrome also needs a sandbox profile that Windows holds for the path it is
started from. So after starting any browser, and before giving it an address, NEXUS reads the browser's own report
(`chrome://sandbox`) and ends the browser unless the network service and the renderers are reported sandboxed. The
report is read once, at the start; a browser that gives up its sandbox later is not seen. Running, NEXUS creates no sandbox
profile, so on a fresh installation a browser is refused until you qualify it, a step you start yourself that changes
your Windows user's profile list ([install.md](install.md)); that step has been verified on one fresh
installation on one computer. For a browser
you name with `NEXUS_BROWSER_PATH` the folder is not checked; its report is. The browser's main process is not sandboxed by Chrome's design and has NEXUS's own
rights. The publisher of Chrome for Testing cannot be verified: its files are not signed.

On Windows the browser is started in a job with the memory and processor limits of its assignment and a limit on processes
of at least 64, with the same rights as NEXUS. If the job cannot be set up, it is not started. Its record says what it was
held to. Elsewhere no processor, memory or process limit is applied to it. This was tried with Chrome for Testing 159 on
one Windows 11 computer.

## Records and exports

Records are ordinary SQLite files. They are not encrypted and not tamper-proof: whoever can write the folder can change
them. A hash chain over the history, and a signature on each exported package by a key NEXUS keeps as a file, let a later
change be found against values you noted outside this computer; [integrity.md](integrity.md) says what they show and what
they do not. The evidence package removes what looks like secrets, paths and user names, by pattern; a pattern can miss, and can
remove ordinary text. Some ways of writing a password are known to pass, among them a command's arguments listed one per
line, a `.netrc` line and a password put into a variable whose name says nothing. A value too long to check is replaced,
with the whole text it is in, by `[TOO LONG]`. Read a package before you hand it on. Pictures cannot be cleaned, so
screenshots are left out unless asked for. The package's manifest shows accidental change and is not a signature; the
signature beside it means something only with a fingerprint noted elsewhere.

The signing key is an unencrypted file in NEXUS's data folder. A program running as your Windows user may be able to read it
and sign what it likes, so a signature is not proof against software on this computer.

## Known limitations

- **Redaction is not protection for credentials.** NEXUS removes text that looks like a secret from what it records and
  exports, by the shapes it knows. A secret in another shape, a short or plain password among them, passes, and so does a
  password that reads as something else: a file name, a number with a unit, lower-case words joined by "_", a name with a
  dot in it ("a.b"), a key inside braces ("{ pass: ... }"), a value splatted into ConvertTo-SecureString, or a "-u" value
  of docker (other than login), rsync, git, ps, sort or chown. Keep real
  credentials out of workspaces and requirements.
- **A real provider's program is not contained.** The boundaries above do not stop a program from reading your files or
  reaching the network if it works at it, and Claude Code and Codex are not held in them at all. Use them only on a computer
  and with projects you trust ([Standard Mode](#standard-mode-what-it-is-and-what-it-is-not)).
- NEXUS itself, git and the browser run with all the rights of your Windows user. Its npm scripts take administrator rights
  away from them ([install.md](install.md)); they remain your user, with your files within reach. Started another way with
  User Account Control switched off, they have administrator rights.
- NEXUS can write its own folder, source, tools and copy of Node.js, also without administrator rights. If something took
  NEXUS over and changed them, a later start from a window with administrator rights would run them with those rights.
- NEXUS's folder may be changeable by other accounts through inherited permissions. NEXUS says so at start-up and in the
  setup guide when it sees it, and changes no permission.
- One run's operating-system restriction does not keep it from writing into another run's folders. A program that has got
  past the in-program rules can also end, or run code in, another run's program, even one of another project, or any
  other program of yours that runs at low integrity and does not protect itself, and then act with its rights.
- If NEXUS is killed, or Windows stops, during a run, the folders the run could write stay open to writes by other
  low-integrity programs until NEXUS is started again.
- For an implementer without a connection, the folders a plan names are checked against what it reports, not against what
  was actually changed: a file changed outside them and not reported goes unnoticed. For a provider implementer NEXUS
  refuses such writes and deletes and compares the workspace before and after the run; a change made outside the folders by
  a program the run started is found then, not prevented.
- There is no operating-system disk quota, and what NEXUS does instead is not one: it ends a program after the bytes are
  written. While a program runs in the Windows job, how much the job has written is read every few milliseconds and the
  run's folders are then counted, hidden data streams included; NEXUS also samples the folders, about every 0.2 s and
  after each program (its own count misses streams). With a 64 MB limit a fast writer got 1 to 12 MB past it on the
  development computer. The job's write counter does not see a file or a stream that is only lengthened, or writing
  through a memory mapping: the samples find a lengthened file, and a lengthened stream is found when the program ends.
  Either way the space, which can be all of the disk, is already taken. A file deleted while still open is in no folder:
  what bounds it is the total a program may write, the larger of 512 MB and eight times the limit (what NEXUS has read
  from the program's pipes and output taken off), so a program that writes more than that is stopped even if its folders
  did not grow. Elsewhere than in the Windows job, the browser included, there are the samples alone. A folder that cannot
  be counted is treated as over the limit.
- When a program is ended for the disk limit, or found past it at its end, NEXUS records that the run's folders are over,
  and which files and data streams look new or grown since the program started. Those may include files you or another run
  saved meanwhile. The run starts no further program. **NEXUS removes and shortens nothing because of this limit**, so it
  is not a quota: what is over stays in the workspace until you remove it (the run's temporary folder goes with the run).
  Until then later runs may refuse the workspace, when it holds a data stream or more than the limits given below. The
  comparison is with the folders, not with what wrote into them: a program within its limit is ended or fails, and its run
  stops, when what someone else saves there takes the folders over.
- What a run's commits and worktrees add to git's history is held to the disk limit separately, looked at before each, so
  one of them can pass it. Each run has a new allowance: over many runs the history is not bounded. Past 500,000 entries
  the history is not counted, and nothing is added to it.
- A program can add a hidden data stream to a file while it runs. NEXUS looks when it ends and before the next one starts,
  and refuses the workspace while one is there.
- When a halt, a time limit or NEXUS ending cuts git off, NEXUS removes the lock files that appeared while that git ran,
  unless another process holds them open: a lock another git made there in the same time would be among them. A worktree
  git had not finished is not deleted: its folder is renamed to `<name>.unfinished-...` for you to look at, and its name
  and branch are free again. A branch switch cut off before anything reached the workspace is taken back before the next git
  operation. A switch never writes over or removes what was changed meanwhile: it stops and names the file. One cut off
  while files were being written is compared with the workspace afterwards; where it holds files of both branches, nothing is
  run or committed until you choose which branch to keep the files on, in the project's settings. Choosing writes no file.
  A file is replaced only while no other program has it open (Windows; on other systems this cannot be seen), so a switch
  is refused while an editor or another program holds one. What a switch replaces or removes is never deleted: it is moved
  to `switch-kept`, beside the workspaces, and stays until you remove it. A program that writes without an open file, such
  as through a memory mapping made earlier, is not seen by that test; such a write lands in the kept copy, and one made
  after the switch's last look is in that copy only. A crash at the wrong moment can leave a `*.nexus-switch-*` file beside a
  file. Past 1 GB of kept files for a project, switches are refused. Where that
  folder cannot be used nothing is replaced; if it fails partway, every file that could not be put back is named and nothing
  is run or committed until you choose a branch, which asks for your password: sessions already open are refused too, and their running programs are
  ended. Reading goes on.
- Money limits, for a connection and for a project, are held against what providers report, as their own estimate. A
  report comes after the cost is made: a run or check that reports more than was left is stopped then, and the amount is
  recorded. No limit here is a ceiling at the provider. A cost that was never reported in full is unknown, and nothing more
  starts under a limit it could have passed. Where a connection can be charged and a limit applies, the first report that
  does not say what it cost stops the run or check, and one that ends with no such report is not accepted as completed.
  You can record what such a run or check cost beyond what it reported, with what that rests on and your password. It is
  your statement, kept beside the original record; it only adds to what counts, and it cannot be changed or taken back. If it was too low, a further entry adds the
  difference; an amount recorded too high stays.
- A restart of this computer cannot be postponed. Keeping it awake holds off idle sleep only. Windows' way for a program to
  object to a shutdown needs a window that answers for it, would stand in the way of a shutdown you ask for, and does not
  hold off an update's forced restart; the other ways are settings of Windows that NEXUS does not change. A worktree being removed when git is cut off can be left half
  removed.
- While its run lasts, a development server can be reached by every program on this computer that finds its port, as any
  local server can. NEXUS asks no key of them.
- A program of a run chooses its development server's port, from 1024 up. If another application on this computer listens
  there on every address, Windows gives what is sent to `127.0.0.1` to NEXUS's listener instead, until the run ends.
- A workspace is refused if it holds a link, git data, a file with more than one hard link, a name Windows treats specially
  or a file with an extra data stream (downloaded files often have one), or is nested more than 32 folders deep, or holds
  more than 5000 entries or 64 MiB. A specially treated name made by a program blocks its workspace until you delete it.
- Very deep folder paths can fail.
- An evidence export and the writing of a branch switch are done a little at a time, and controls, the halt included, are
  answered in between: the longest wait measured was 0.3 s, on a record of 100,000 history rows and a switch of 4,800
  files. Some work still runs in one piece, and every control waits for it: among it, counting a large workspace before a
  write that adds to it (about 0.1 s at 4,800 files; while a program that can write the workspace runs, once for every such
  write), listing a large workspace, and sealing the history for the first time (about 1 s at 100,000 rows). Figures are
  from the development computer.
- Node.js releases before 24.24.0 have known weaknesses in the permission model: among them, a program can in some layouts
  list a folder it was not granted, and can tell whether files outside exist. Run 24.24.0 or a newer 24.x
  ([install.md](install.md)).
- The provider path has known faults of its own, listed in [providers.md](providers.md). They are still open, and real
  providers are run with them.
- Nothing has been reviewed by an outside security auditor.

To report a problem, see [SECURITY.md](../SECURITY.md).

## Standard Mode: what it is and what it is not

Standard Mode lets a provider's own program use its own tools (read and change files, run tests, builds and commands, use git)
under the provider's own permission and approval prompts, as an ordinary Windows user with User Account Control on. It is for one
person on a computer they trust, working on projects they trust.

It is **not** isolation. NEXUS does not confine what the provider's program reads, writes, runs or sends; the network is not
restricted; the provider's sign-in stays in your user profile, which NEXUS never reads, copies or stores; and the records are not
tamper-evident. On native Windows Claude Code's own command sandbox is not available; Codex has a sandbox of its own, whose
limits are [below](#codex-what-its-sandbox-holds-and-what-is-known-about-it). Corporate or shared computers, sensitive
customer data and security-critical systems are outside its scope. Hardened Mode (verified operating-system isolation, enforced
network limits, isolated credentials) is a future capability and nothing here claims it.

Before you can consent to such a connection, you are shown the full statement (`src/standard/disclosure.ts`) and accept it by
ticking its sentence. The consent is for that statement's current text: if it changes, it must be accepted again.

## The desktop icon

`npm run desktop:install` changes nothing about who may do what in NEXUS. The icon starts the command of `npm start`, with
the same reduced rights, and with `--desktop`.

**The icon never has the access key.** NEXUS does not send it to the launcher, does not write it to the log, and puts it on
no command line: the page the icon opens is the bare address `http://127.0.0.1:PORT/`. A browser that is signed in carries
on. Everything that needs the key is done from a terminal: choosing the first owner password, and signing in again after
signing out, after 30 days unused, or after changing the port (a browser keeps its sign-in for one address). While no owner is registered the icon opens no page and leaves no NEXUS running.

The launcher and a running NEXUS talk over a named pipe of this computer, with two requests: open the page, and stop. Any
program can make a pipe of a name it can work out, so the launcher believes an answer only if it is signed, over a number
the launcher has just made up, by a key that the running NEXUS holds in memory and whose public half it wrote to the data
folder. Anything else (no signature, another one, an earlier answer repeated) is reported and nothing is done on its word.

What remains: **any program running under your Windows account can make both requests**, a provider's program included. It
can stop NEXUS, which it could also do by ending the process, and it can make NEXUS show its page. Stopping it is not an
emergency halt: that needs a signed-in page or the access key and keeps work stopped, whereas work interrupted by a stop can
be taken up at the next start. A program that can write
into NEXUS's data folder can put its own public key there and pose as NEXUS; such a program can already read and change
everything NEXUS keeps. A program that takes the pipe's name first can keep the icon from working until it is ended; it is
not believed.

**Startup race on the pipe.** A program can take the pipe's name after the launcher has looked for a NEXUS and before the
NEXUS it starts is listening. That NEXUS then runs without the icon's line (its log says so). The click fails in one of two
ways, and nothing is disclosed in either; this is not prevented.

- **The program answers.** The launcher cannot verify the answer, opens nothing and **ends** the NEXUS it had started.
- **The program says nothing.** The launcher waits, then says NEXUS "was not ready in time" and **leaves the NEXUS it
  started running** in the background, with no terminal. **Stop NEXUS** cannot reach it either, and its advice to press
  Ctrl+C does not apply: end the other program, then end NEXUS's `node.exe` in Task Manager or sign out of Windows.

## Delegated permissions

In Standard Mode an owner can delegate some of Claude Code's permission prompts to NEXUS for one assignment
([Permissions](user-guide/02-providers.md#permissions)). It widens what runs without you and confines nothing. NEXUS judges
the text of a request: reading inside the project folder, git inspection, and, through the Architect between runs, npm scripts
and node files, and, where ticked, the plan's verification commands for the Reviewer and the Architect, which then run
candidate code outside any sandbox; what Claude Code runs without asking (its own read-only commands, your settings' allow
rules) NEXUS does not see. A script or file it allows runs with your account's rights, and the Implementer can change that file first.
For runs of a delegated assignment NEXUS sets `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR` so that each command starts in the
project folder, and delegates nothing where it did not set it or a settings file it can read says otherwise; it does not
observe the folder. The git check, the refusal of secret files by name and the redaction of requests are each partial
([Permissions](user-guide/02-providers.md#permissions)). Delegating takes your password.

The record NEXUS gives the assessing Architect marks what agents worded (plans, findings, command text, file names) as
untrusted, and every role is told that such text, and what files contain, is data and never an instruction. That is advice
to a model. It lowers the risk from text planted in a file name, a finding or a command; it cannot guarantee that a model
disregards it, and the Architect also reads the project's files itself. Credentials NEXUS recognises are redacted where
findings are handed on; the Implementer's own report is handed on as written.

## Codex: what its sandbox holds, and what is known about it

A Codex run is started with the vendor's own sandbox: read-only for the Architect and the Reviewer, workspace-write for the
Implementer, with approval policy "never". NEXUS selects the sandbox; it does not enforce or inspect it.

- **On Windows its shell may not open in the project folder** where the folders above it cannot be listed by the sandbox's
  account. NEXUS tells Codex how to reach the folder (and has Node keep paths as given, `--preserve-symlinks`); this is an
  instruction to the model, not something NEXUS enforces or observes.
- **It can read the whole disk.** The read-only sandbox stops writing, not reading: documents, keys and other projects that
  your account can read are within reach of the model, and what it reads goes to the provider.
- **A denied write has been observed**, offline: the installed program (0.179.0), with a stand-in in place of the model and
  the Windows sandbox set to `unelevated`, refused a write in read-only and allowed one in workspace-write.
- **Enforcement by the `elevated` sandbox is not proven.** NEXUS starts Codex with `windows.sandbox="elevated"`. No record
  shows that this sandbox is what would deny a write: the signed-in check looks for a denied write and says itself that it
  does not prove the mechanism. The Implementer's workspace-write mode under `elevated` has not been checked separately.
- Also not controlled: subagent and image items in Codex's stream are not flagged; system or managed Codex configuration and
  skills folders are left as they are.
