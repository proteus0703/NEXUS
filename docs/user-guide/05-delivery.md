# 5. Delivery: applications and how to start them

[Contents](README.md) · Previous: [The engineering workflow](04-workflow.md) · Next: [Limits, stopping and recovery](06-limits-stopping-recovery.md)

Finished work has a **Delivery** section in Engineering Control. Before you accept, it is headed **How it will be
delivered**.

![The Delivery section of an accepted website](images/delivery.png)

1. **Open application**: opens the delivered web page on the computer NEXUS runs on. Offered only for an `.html` file inside
   the project folder.
2. **Open project folder**.
3. **When the instructions were true**: they and the verification describe the work as it was checked then.
4. **Start it**, with **Prerequisites**, **Install** and **Use it** around it.
5. **Known limitations**: what the Implementer recorded, partial coverage and findings that did not block.
6. **Delivered files**.

![Delivered files and the verification results](images/delivery-verification.png)

1. The files, over all candidates of the assignment, and whether each is still there.
2. Each requirement with the Architect's verdict, and the independent review's.

## What NEXUS does and does not do with the instructions

- **It runs none of them.** Install and start commands are text for you to read and run yourself. Read them first: a model
  wrote them.
- The Implementer writes them, and the Architect must find them right before the result reaches you. If not, they are
  [corrected](04-workflow.md#when-the-architect-finds-something-not-met) first.
- A link is offered only for an address on the computer itself. Another kind of address is shown as not usable, with no link.
- **This computer only** and **not reachable from other devices** are said where they apply. NEXUS opens nothing to the
  network for you. A link is shown only for an address on the computer itself.
- On a paired remote device the **Open** buttons are not offered, and NEXUS refuses the request.

The instructions suit the kind of thing delivered: a website, a desktop application, a command-line tool, a script, a
service or a library. Where it does not run by itself, the section says so.

## Then and now

The instructions and verification are a record of the past. The folder, whether each file is there, and what the **Open**
buttons open are **as they are now**. Where a later assignment of the same project has recorded changes since, the section
names it, and marks each file it changed: the old instructions may no longer match. A change made by hand, or by a run that
never produced a result, is not known to NEXUS.

## Assignments accepted before this existed

They stay accepted and are not reopened. Their Delivery section shows the files, the verification and the folder, and says
that no delivery instructions were recorded. NEXUS does not make any up.
