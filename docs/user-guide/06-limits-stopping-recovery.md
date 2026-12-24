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

## When retries and corrections run out

| Limit | Default | When it is used up |
|---|---|---|
| **Attempts per step** (counted afresh in each correction cycle) | 2 | A step that is blocked or gives an invalid reply a second time ends the **assignment as Failed** at once, without asking again. A run you stopped, or one never sent, does not count |
| **Runs per assignment** | 20 | The **assignment ends as Failed** |
| **Correction cycles** (failed reviews and rejected delivery instructions together) | 2 | The assignment is **Blocked** and asks whether to allow one more. Approving (with your password) adds one; rejecting ends the assignment |

So after a first failure you have **one** retry. Read why it failed before approving it. Instead of approving, you can
change the assignment's requirements: the Architect plans again and the counts of attempts start over. A failed assignment
cannot be reopened; make a new one.

Where the Architect found requirements unmet, a retry is offered each time, but once the Architect has had its two attempts
on that work, approving ends the assignment as Failed without running anything.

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
