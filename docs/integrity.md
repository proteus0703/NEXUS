# Evidence integrity and local verification

NEXUS can show, on this computer and without any outside service, that a copy of an evidence package is the one that was
made, and that the history it keeps has not been changed since a moment you noted. It cannot make either of these
impossible to change. Nothing here is tamper-proof, and nothing here uses a timestamp service or a hardware key.

## What you have to do

None of this is worth much unless one value is written down somewhere this computer cannot write: on paper, a phone, or
another machine. A file beside NEXUS, or on a drive that stays plugged in, does not count.

1. When you export a package, make a receipt from it at once:
   `node tools/verify-package.ts <package.zip> --write-receipt <receipt.json>`
   It ends with "NOT VERIFIED", which is right: nothing has been compared yet. Move the receipt off the computer, or note
   the three values the command prints (manifest digest, chain head, key fingerprint). The page also shows the manifest
   digest when it saves the file.
2. Note the signing key's fingerprint once. NEXUS prints it at every start, and
   `node tools/verify-package.ts --key <data folder>` prints it too.

## Checking

All checks run offline and need only Node and this repository. Run them from a copy of NEXUS you trust: a changed verifier
can print anything. The data folder, which holds `nexus.db` and the key, is `var/operational` under `npm start`, and a
folder under `var/ui-demo` in the demonstrations, each with a key of its own.

| Question | Command |
|---|---|
| Is this the package I noted? | `node tools/verify-package.ts <package> --receipt <receipt>` or `--manifest-digest <hex>` |
| Was this package made with my installation's key? | `node tools/verify-package.ts <package> --key-fingerprint <hex>` |
| Is the history in the database still what it was? | `node tools/verify-package.ts --record <nexus.db> --receipt <receipt>` (may be repeated) or `--chain-head <entries>:<hex>` |

`<package>` is the `.zip` as NEXUS wrote it, or a folder it was unpacked into. A `.zip` that was packed again is refused:
check the unpacked folder. The record check opens the database read-only and may run while NEXUS is running.

| Exit code | Meaning |
|---|---|
| 0 | VERIFIED: nothing wrong, and it agrees with something you noted outside |
| 1 | FAILED: something is changed, missing, added or does not match. The reason is printed |
| 2 | The command was not understood |
| 3 | NOT VERIFIED: nothing wrong was found, and nothing verifies it: nothing was given to compare with, or the package or record is from before this existed (unsigned, unchained) |

## The three mechanisms

**Manifest.** `manifest.json` lists the SHA-256 and size of every file; `manifest.sha256` holds its own digest.

**Signature.** `manifest.sig` is an Ed25519 signature of `manifest.json`. NEXUS makes the key at its first start or export
and keeps it as `evidence-signing.key` in its data folder, unencrypted. It is never put into a package, and an existing key
file is never written over. If it cannot be read, packages are exported unsigned and say so. If the file is deleted, a new
key is made, with another fingerprint. The signature covers the list of files and the chain head.

**Record chain.** A SHA-256 hash chain, in the table `record_chain`, over: requirement snapshots, transitions, findings,
candidates, decisions, security events, approval requests (what was asked, not how it was answered) and agent runs that
were judged (completed, blocked, failed or invalid; a run that was cut off or set aside can still have its kept work taken,
so it is not sealed). A row is sealed when NEXUS next starts or exports a package, not when it is written. Sealing changes no other table
and not the schema version.

An export first checks the whole chain. If a sealed row was changed or removed, the package says so in its report and data
(how many, not which: the row may be another project's), and the verify command prints a `WARNING`. The record check names
the rows. This finds only a change by someone who did not compute the chain again.

## What it shows, and against whom

| Who | What is found | What is not |
|---|---|---|
| Damage: a bad disk, a broken copy, an accidental edit | A changed file of a package; a changed or removed sealed row | Damage to a row before it was first sealed |
| Someone who has a copy of a package, but not your key | Any change to it, if you give your key fingerprint, receipt or manifest digest. A removed signature | Nothing, if you give none of these: they can sign with a key of their own |
| Someone or something that can read NEXUS's data folder (another program running as your Windows user) | A rewrite of a package, only against its noted manifest digest | They can sign with your key: the fingerprint alone does not tell their package from yours |
| Someone or something that can write the database | A changed or removed row sealed before a head you noted, when you check that head | They can compute the chain again; without a noted head the record looks whole. A row changed before it was sealed |
| Your Windows account or an administrator on the running computer | Only a difference from what you noted elsewhere earlier | Anything else. They can rewrite the record, the chain, the key, NEXUS itself and this verifier |

A verified package is not a true one. It shows the package is the one noted, or was put together by a holder of the key.
It does not show that the work happened as described, that the record was right when it was sealed, or that a person made a
decision. The chain head in a package says what the history's head was; the package's content is cleaned and cut, so it
cannot be recomputed from the database.

## Not covered

- Current states, project settings, halts and pauses, sessions and other tables NEXUS rewrites.
- The execution record, evidence files before they are exported, provider records (`providers.db`) and the owner sign-in
  audit (`auth.db`). Some have their own append-only guards; none is chained.
- The time of anything. All times are this computer's own.
- Packages and records from before this: they are read and their digests checked, and are reported unsigned and unchained.

## Cost

On a synthetic record of 100,000 history rows (about 100 MiB) on the development computer: the first seal took 1.1 to
1.7 s and added 22 MiB; later seals about 0.1 s; a full check about 1 s. An export checks the whole chain, so it takes that
much longer. The engine does nothing extra as it works, and a halt does not touch the chain.

An export of so large a record takes 5 to 9 s. NEXUS goes on answering meanwhile, a halt request included: the longest it
did not was 0.3 s. The history is sealed first and then read through a connection of its own, so the package is the record
as it stood when the export began; what is written during it is in the next one. One package is made at a time.
