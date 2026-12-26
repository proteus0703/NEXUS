# 4. The engineering workflow

[Contents](README.md) · Previous: [Projects and assignments](03-projects-and-assignments.md) · Next: [Delivery](05-delivery.md)

## The three roles

| Role | Does | May not |
|---|---|---|
| **Architect** | Turns the requirements into a plan and says which paths may change. At the end judges each requirement, and the delivery instructions, against the work | Change files |
| **Implementer** | Builds what the approved plan says, runs tests, records how the result is delivered. Corrects what review found | Change paths outside the plan; approve its work |
| **Reviewer** | Independently checks the candidate and records findings | Change files |

## The whole workflow

```mermaid
flowchart TD
    S[Start assignment] --> P[Architect plans]
    P --> OP{You: approve the plan?}
    OP -->|approve| I[Implementer builds]
    I --> R[Reviewer checks]
    R -->|blocking finding| C[Implementer corrects] --> R
    R -->|pass| V[Architect verifies requirements<br/>and delivery instructions]
    V -->|something not met| C
    V --> OA{You: accept the result?}
    OA -->|accept, two steps and password| D[Accepted: Delivery]
    OA -->|reject| X[Rejected]
    OP -->|reject| X
    V -->|needs a decision of yours| B[Blocked: your decision]
```

After you approve the plan, NEXUS hands the work from one role to the next by itself and stops for you only at a decision.

### How the Architect coordinates

The Architect runs the engineering work between your approval and your acceptance:

1. It plans the assignment and instructs the Implementer.
2. When the Implementer has reported, it writes what the Reviewer is to verify of that candidate.
3. It reads the review and the record of the work, judges every requirement itself, and decides what happens next: you are
   asked to accept, or it sends the Implementer the corrections with its own instructions, and the Reviewer checks the new
   candidate.

The Architect judges the work against the approved requirements, what it is for and what accepting it needs. A plan or
design is judged as one: what only building it can settle belongs to that later stage. A finding that is true but does not
stop acceptance is carried forward rather than corrected: the question you are asked to accept lists what the Architect
carries and the Reviewer's non-blocking findings.

A failed review goes to the Architect, not straight back to the Implementer. A finding of the Reviewer on a requirement the
Architect finds met is kept on record and not sent on. A passed review does not oblige the Architect to pass, and the other
way round: it can find nothing unmet although the review failed. It then has to say why, and the question you are asked
shows the Reviewer's verdict and findings, the Architect's reasons and anything not verified. The review stays on record as
the Reviewer gave it, and accepting remains your decision. Likewise, to send a correction for a requirement on which a
passing review noted only non-blocking findings, the Architect has to say why they stop acceptance. Each correction counts against your [correction limit](06-limits-stopping-recovery.md#execution-limits),
if you set one.

Where something could not be checked at all, the Architect says so and why. You are asked to accept with each such item
listed as **NOT VERIFIED**; nothing is recorded as met that nobody checked.

Where correcting is not enough, for example it needs a change of scope, more permission or money, the Architect says so and
you are asked instead. You can allow a retry, which only repeats the assessment, or **Send these findings to the
Implementer**. What the Architect cited for each requirement is in its panel and in the exports.

The Architect is shown how each earlier candidate fared, so that one matter refined again and again is seen as one however
it is worded. It is also responsible for the work getting somewhere: where corrections no longer make progress, where its
findings and the Reviewer's keep contradicting each other, or where the same permission keeps being refused, it is to bring
the assignment to you, with your options, instead of sending it round again. This is its judgment, not a count. One
safeguard is NEXUS's own: where every requirement rejected now was also rejected on two earlier candidates, and the
Architect does not say what has advanced, you are asked; the question says which of them have been unmet without a break
and which had been resolved and came back. Whatever the Architect says, the [correction limit](06-limits-stopping-recovery.md)
(five unless you choose otherwise) stops the rounds.

### Answers with a fault in their form

A document a role returns can be wrong in form, for example a field missing. NEXUS keeps the answer, tells its author
exactly what is wrong and asks for that to be put right: no work is repeated and you are not asked. This goes on while it
gets somewhere: every fault is new, or none has come back and fewer are left. You are asked when the same kind of fault is
made again (the same thing wrong with the same field, at another place in a list or under another name the agent chose) and
that is no longer so, or when your attempt limit for the step leaves no room. NEXUS never fills in or alters an answer. An answer that breaks a safeguard, such as a file
outside the project, or that approves itself, is never handed back this way.

### One conversation for each role

With Claude Code and Codex, each role keeps one conversation of the provider's own for the assignment: later steps and
corrections are follow-ups in it, and no role sees another's. A follow-up carries the instructions, the requirements and
what is new; what that conversation was already given is not sent again. NEXUS keeps the whole record. A provider may
itself shorten a long conversation. Where Claude Code reports that it did, the next run is given everything again. Where
it reports the conversation under another identity, the run is completed and judged as usual and the next run is given
everything again. A correction carries the approved plan, so that a conversation begun again has it.

A new conversation, given the whole record, is begun when the role's model, permissions or project folder changed. It is
also begun at once, in the same run, when the program answers that it has no such conversation and ran nothing. Any other
failure to continue is not repeated: the run is reported as failed, and the run you start next begins a new conversation.
A usage limit, a sign-in problem or your own stop does not cost the conversation. A program that has already shown work
when something goes wrong is ended and is not run again.

Where a program says the conversation has no room left, the run is blocked and the conversation set aside; a retry begins a
new one from the record. If the refused request was already a whole new task, the retry leaves more of the older history
out, in marked excerpts. Where nothing more can be left out, nothing is sent and you are told to use a model with a larger
context or narrow the assignment.

Ollama has no conversations of its own, so it is given the record each time. Claude Code and Codex **keep a transcript of
these runs on this computer**, in their own folders (under `.claude` and `.codex` in your user folder), as they do for
your own sessions. NEXUS does not remove them.

### Permissions during unattended work

If you delegated permissions ([Permissions](02-providers.md#permissions)), a step can sit between the Implementer and the
Reviewer: the Architect decides what was asked for, and the Implementer continues with what was allowed. You are asked for what
needs more than you delegated.

## Approving the plan

![A plan waiting for your decision](images/plan-approval.png)

1. **Review decision** takes you to the question. It answers nothing.
2. The question, in Engineering Control, with what you are approving below it.
3. **Approve**: the implementation starts.
4. **Reject** is final. To stop without ending the assignment, use Pause or Halt.

## Final acceptance

![The finished work waiting for acceptance](images/result-approval.png)

1. **Accept, step 1 of 2**. A second button then confirms, and NEXUS asks for your password.
2. **Reject**.

Before you accept, scroll down: what changed, the review, the verification and **How it will be delivered** are there.

![The password confirmation for acceptance](images/accept-password.png)

1. Your password. The dialog names the assignment, the project and the exact candidate.
2. **Confirm**. Acceptance is final.

## Decisions across projects

Engineering Control shows only the selected project's decisions. A decision in another project is shown on that project in
the side list, in the waiting counter and under **Approvals**.

![One project complete while another waits](images/isolation.png)

1. The project list: **Unit converter** has one decision waiting.
2. The waiting counter, across all projects.
3. **Approvals**.
4. The selected project shows its own state only.

![The Approvals list](images/approvals.png)

1. **Open decision**. Each entry names its project and assignment.

A project with a waiting decision cannot be archived.
