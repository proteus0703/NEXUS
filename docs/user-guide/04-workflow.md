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
    V -->|delivery instructions wrong| C
    V --> OA{You: accept the result?}
    OA -->|accept, two steps and password| D[Accepted: Delivery]
    OA -->|reject| X[Rejected]
    OP -->|reject| X
    V -->|only requirements not met| B[Blocked: your decision]
```

After you approve the plan, NEXUS hands the work from one role to the next by itself and stops for you only at a decision.

### When the delivery instructions are wrong

The Architect's reasons go back to the Implementer, who corrects the instructions; the Reviewer checks the new candidate and
the Architect verifies it again. This happens by itself: your approved requirements stay as they are, and you are asked only
to accept the result. A requirement found unmet at the same time is corrected with them. It counts as a correction, against
the same [limit](06-limits-stopping-recovery.md#when-retries-and-corrections-run-out) as a failed review. The reasons are in
the Architect's and the Implementer's panels.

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
