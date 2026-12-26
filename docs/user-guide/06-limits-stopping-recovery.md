# 6. Limits, stopping and recovery

[Contents](README.md) · Previous: [Delivery](05-delivery.md) · Next: [Remote access and mobile](07-remote-and-mobile.md)

## How a run is paid for

| Kind | Which | What it costs |
|---|---|---|
| Subscription | Claude Code and Codex, signed in with your plan | Your plan's allowance. NEXUS cannot see how much is left |
| Local | Ollama, a model on your computer | Your computer's time |
| Chargeable per use | An API-billed sign-in | Money at the provider. No NEXUS connection for Codex can be approved for an API key |

A connection is approved for one source of payment. A run that would be paid from another starts nothing.

## Consumption limits

![The limits of the whole installation](images/limits.png)

1. **Save limits**: projects and agents at once, agents on one provider, runs in total, and a budget of run units (NEXUS's
   own count, not money).
2. **Save longest step**: no project can give a step more time than this.

**Project settings** holds a project's own limits: agents at once, runs allowed, run units, time per step, reasoning
ceilings, economy mode, and a money limit. The money limit is held against what providers report as their **estimate**. It
is not a ceiling at the provider, a subscription run is not billed by it, and Codex and Ollama report no cost.

**Provider runs** says what ran, what it reported using, and what you were asked.

![Provider runs of a project](images/provider-runs.png)

1. **Refresh**.
2. **Open Providers**.
3. **Show what it did**: a run's record.

## Pause, Halt and Emergency halt

![The project menu, with Emergency halt all](images/project-menu.png)

1. **Pause project** stops starting new work in this project.
2. **Halt project** stops this project until you clear the halt.
3. **Project settings**.
4. **Emergency halt all** stops every run and ends the programs NEXUS started, without a password. A program that detached itself can be missed and keep running. When you are signed out, the page must have been opened from an address with the access key; one opened by the desktop icon has none ([Stop NEXUS instead](01-getting-started.md#stopping-and-restarting), which is not the same).

![All projects halted](images/halted.png)

1. The banner says why nothing runs.
2. **Clear halt**. Nothing restarts by itself.

A stopped run is recorded as stopped. Where NEXUS sees that it could not end something a run started, it says the run is not
confirmed. It cannot see a program that detached itself, so no such warning is not proof that nothing is left running.

## When a step cannot start

A step that NEXUS would refuse is not run and not lost. The status line and the role's panel say **Blocked** (something
needs you) or **Waiting** (it needs room), why, and where to fix it.

| Why | What happens once it is resolved |
|---|---|
| No consent yet, or a limit of the project or installation | The request is remembered, and a step that is still authorised **starts by itself** once you give the consent or change the limit. NEXUS offers it again after a restart too |
| Waiting for room, or for a stopped run to end | Starts by itself |
| No connection for the role, or one that has to be replaced: you chose another connection for a role (also the first one) or saved a materially changed one | The request is **dropped**. Once the connection and its consent are in place, press **Continue** yourself |
| You paused or halted, took consent back, or archived the project | The request is **dropped**. Lift the stop, then press **Start**, **Resume** or **Continue** yourself |
| Finished work of a cut-off run is waiting | Choose **Use the finished work** or run the step again |

A limit that belongs to a connection, such as its total cost limit, is part of that connection: changing it is a change of
the connection.

## Ending an assignment you will not finish

An assignment that is paused or blocked, including one stopped by a run or attempt limit with no question to answer, can be
ended: **Assignment**, **End unfinished assignment**, and your password. Where a question is waiting, answer it with
**Reject** instead. A halted assignment is ended after the halt is cleared and it is paused or blocked.

It is recorded as rejected: not accepted and not complete. No model is called, no limit has to be raised, and the files,
candidates, evidence and decisions stay. It cannot be taken up again. Once every assignment of the project is accepted or
rejected, [Purge development files](09-project-storage.md) is offered.

## Interrupted runs, recovery and retry

![A blocked step waiting for your decision](images/blocked-retry.png)

1. The question, with why it is stopped.
2. **Approve** a retry. It runs the step again at once; on a paid provider that is another run.
3. **Reject** ends the assignment.
4. **Review decision** brings you here.

| What happened | What NEXUS does |
|---|---|
| A step's work had finished before NEXUS stopped | Uses it, with no new call. Where it asks you: **Use the finished work** |
| NEXUS stopped before the provider was asked | Runs the step |
| The provider's program could not be started | Tries again after 1, 2, 5, 10, 30 and 60 minutes, then leaves it to you |
| A run may have been sent and no finished answer is kept | **Waits for you** and says why |

NEXUS does not resume a provider's half-finished session, and repeats no run that may have changed files or used your
allowance. It never goes on by itself after your pause or halt, without consent, past a limit, or for a rejected assignment.

## Execution limits

**Provider defaults are the normal setting, and there is nothing to configure.** A new project sets no turn, run or attempt
limit of its own: each provider's program manages its own runs, context and turns. NEXUS carries an assignment through
implementation, review, assessment and correction, and stops at your final acceptance or where it needs you.

**Correction cycles are the exception: five for each assignment unless you choose otherwise.** At the limit the assignment
is **Blocked**, naming its current candidate and what is still unmet, whatever progress the Architect reports. Nothing is
accepted. Allowing one more goes straight to the correction, with no earlier step repeated. You can set another number, or
`none` for no limit. A project where you pressed **Use provider defaults** in an earlier version holds an explicit "no
limit" and stays unlimited: empty the **Correction cycles** box and save, or press the button again. The default also applies to assignments already open in a project where you never chose a limit; one
that has made five or more corrections asks at its next.

To restrict a project, use **Project settings → Advanced: execution limits**: type a number, `none` for no limit, or leave a
box empty to keep the project's own, or the default of five correction cycles. **Use provider defaults** removes the turn,
run and attempt limits and returns correction cycles to five. No limit ends an assignment.

| Optional limit | When it is reached |
|---|---|
| **Turns in one provider run** (Claude Code and Ollama; Codex takes none) | The step is continued by a new run |
| **Agent runs for one assignment** | The assignment waits until you raise or remove the limit |
| **Attempts at one step** | The assignment waits and asks. Each approval gives one more run |
| **Correction cycles** | **Blocked**, asking whether to allow one more |

A project made by an earlier version may hold that version's own defaults (20 or 40 turns, 20 runs, 2 attempts, 2
correction cycles, 10 minutes a step). Nobody chose those, so they count as unset (correction cycles: five); the stored record is not rewritten. The
same holds for the earlier built-in run counts, 100 for a project and 500 in all: no run count ends work unless you set one,
and an emptied field takes it away. Any
other stored value stays in force. An earlier project for which you did choose one of exactly these numbers has to have it
set again.

### What stays in force

These are not engineering limits and no setting here changes them:

- the provider's own restrictions, permissions, subscription allowances and usage limits, which NEXUS never goes round;
- money limits: of a run (at most USD 5 as estimated by Claude Code), of a connection and of a project, and consent;
- the time limit of one step ([quick start](../quick-start.md)): 4 hours unless you set another, never more than 24;
- safeguards on the computer: what one program may use of memory, processor, disk and time, and the size of any one message
  a provider's program sends (4 MiB);
- Ollama, whose tool loop NEXUS drives: a model whose requests and results have all been seen before for three turns
  running, repeated or going round, is stopped as making no progress;
- the installation's ceilings per assignment under **Limits** (agent turns, run time, correction cycles), which are empty
  unless you set them and are separate from the project's five correction cycles. A value saved by an earlier version stays until you clear it.

### Continuing an unfinished step

A run stopped at a turn limit, or because one message was larger than NEXUS will read, keeps its work. A new run is told what was
changed and why the last one stopped. Changed files alone do not count as progress: the folder has to be in a state not
seen before. Where it is not, or after three continuations, the Architect looks at the step first. NEXUS waits for you when
runs in a row get nowhere, when the Architect has looked three times and the step is still unfinished, or when the
Architect's own look cannot finish. Where every rejected requirement is rejected for a third time, NEXUS waits for you
unless the Architect says what has advanced and the folder is not back in a state an earlier candidate left. A run stopped for time or money is not
continued by itself.

### An assignment that a limit ended earlier

Versions before this one could end an assignment as **Failed** when a limit was passed. Such an assignment has a
**Reopen this assignment** button. Reopening runs nothing, changes no earlier record, and ends any permissions you had
delegated for it: delegate again if you want them. The assignment then waits for you.

- Where a finished report was refused only for its turn count and the folder is exactly as that run left it, **Use the
  finished work** takes it with no new call. The run stays on record as it ended, the adoption is recorded as your own
  step, and the Reviewer and Architect are told where the candidate came from.
- Otherwise you are told it cannot be used as it is. Approving the retry continues the step, and the new run is given the
  earlier report as that run's own account.

An assignment that failed for another reason cannot be reopened; make a new one.

**A retry repeats the same step.** Where the Architect found requirements unmet (and the delivery instructions right), a
retry only asks the Architect to judge the same work again; to have the work changed, revise the requirements.

## History, archiving and restoration

Every assignment keeps its conversations, candidates, findings and decisions. **Completed assignments** in Engineering
Control lists the selected project's own. **Project → Export evidence** saves the record as a .zip file
([integrity.md](../integrity.md)).

![Archive project, at the end of Project settings](images/archive.png)

1. **Archive project** hides it and stops new work. Nothing is deleted.

![Archived projects shown again](images/archived.png)

1. **Show archived** / **Hide archived**.
2. An archived project is marked. Open it and choose **Restore project** in Project settings. Nothing held before runs until
   you press **Continue**.
