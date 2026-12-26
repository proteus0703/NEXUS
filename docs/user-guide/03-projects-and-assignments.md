# 3. Projects and assignments

[Contents](README.md) · Previous: [Providers and consent](02-providers.md) · Next: [The engineering workflow](04-workflow.md)

## Creating a project and choosing its folder

![The New project form](images/new-project.png)

1. **Project name**.
2. **Requirements**, one per line. They govern every assignment of the project.
3. **Start from**: **Create a new project**, or **Open an existing project folder** (your own codebase, used where it is).
4. For a new project: **A new, empty workspace** (a folder NEXUS keeps) or **A new folder at a place you choose**.

**Folders are on the computer NEXUS runs on.** Type the full path from the drive, such as `C:\Projects\my-app`, or press
**Browse**. NEXUS copies nothing and creates no repository; your version control stays yours. The folder cannot be changed
while a run is under way, nor once work was planned against it.

As you type or paste a path, **What will be used** follows it: the folder, and the space free on that drive. A drive that
is not there is said to be **Not available**, and an existing folder that cannot be used says why. NEXUS checks the folder
in full when you create the project.

In a folder of your own, know this:

- Folders of version-control data, installed dependencies and caches (`.git`, `.hg`, `.svn`, `node_modules`, `.venv`,
  `venv`, `__pycache__`) are not watched. A change a provider's program makes inside them is not in the list of changed
  files or in the review.
- Apart from those, the folder may hold up to 50,000 entries and 1 GiB, and no links.
- A role whose provider has no tools of its own (Ollama) cannot run tests there. A test that could not be run is not
  verified.

## Blueprint and requirements documents

![The blueprint folder and the Create project button](images/new-project-blueprint.png)

1. **Blueprint folder** (optional): requirements, designs or engineering plans kept apart from the project.
2. **Browse**.
3. **Create project**.

NEXUS hands the folder's text documents (up to 64 KB each, 256 KB together, 400 entries, folders 8 deep) to the Architect
and the Reviewer with their task. The Implementer gets the requirements and the approved plan. **Project settings** says
whether the delivery is **Complete** or **PARTIAL**, and **Show what is handed over** lists what was included and left out.

> **Limitation.** A role cannot ask for a blueprint document that was not handed over. For engineering against a large body
> of documents, above these limits, do not rely on this version.

A blueprint folder may not overlap any project folder, and neither may be, hold or be inside the folder where NEXUS keeps
its records.

![Project settings: team, workspace and blueprint folder](images/project-settings.png)

1. **Rename** the project.
2. **Team**: what each role runs on.
3. **Workspace on this computer**: the project folder.
4. **Requirements and blueprint documents**.

## Creating an assignment

![The New assignment form](images/new-assignment.png)

1. **Assignment title**.
2. **Requirements and instructions**. Each paragraph, separated by an empty line, is one requirement that the plan and the
   review must cover (up to 50, 2,000 characters each).
3. **Create assignment**.

![The assignment created and not yet started](images/assignment-created.png)

1. **Start assignment**.
2. The **Assignment** menu: new assignment, view or edit, pause.

## Revising requirements

**Assignment → View / edit assignment** shows the title, the requirements and every revision.

![The assignment view of an accepted assignment](images/assignment-view.png)

1. The **title**.
2. The **requirements**.
3. The **revision history**.

- **Before it is started**, change what you like.
- **After planning**, a changed requirement makes a new revision. The plan and the open question are void, the Architect
  plans again, and you approve the new plan. Files and earlier records are kept.
- **While work is under way**, pause first and wait for the run to stop.
- **An accepted, rejected or failed assignment** cannot be changed, as above. Make a new one.
