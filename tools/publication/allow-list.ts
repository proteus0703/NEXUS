/**
 * What a publication candidate may hold (NEXUS-07 §12). Only files that git tracks AND that are named here, and in no
 * withheld folder, are copied. Everything else stays in the private repository, and the builder lists it. Internal records
 * (docs/evidence) are on no list. LICENSE goes out only when the owner has confirmed a licence.
 */
import type { AllowList } from "./build.ts";

export const ALLOW: AllowList = {
  directories: [
    { path: "src", extensions: [".ts", ".mts", ".mjs"] },
    { path: "ui/public", extensions: [".js", ".css", ".html"] },
    { path: "native", extensions: [".cs", ".cjs", ".mjs"] },
    { path: "tools", extensions: [".ts"] },
    { path: "test", extensions: [".ts", ".jsonl"] },
    { path: "testkit", extensions: [".ts"] },
    { path: "demo", extensions: [".ts", ".js", ".json", ".html"] },
    { path: "assets", extensions: [".ico"] },
  ],
  files: [
    ".gitattributes", ".gitignore", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.ui.json",
    "test/fixtures/adapters/claude-code/README.md",
    // A stand-in for a vendor's program, of NEXUS's own: the launcher tests start it to see what a program is given and how it is ended.
    "test/fixtures/stream-child.mjs",
    "README.md", "CONTRIBUTING.md", "SECURITY.md",
    "docs/overview.md", "docs/architecture.md", "docs/install.md", "docs/quick-start.md", "docs/demo.md", "docs/security.md",
    "docs/remote-access.md",
    "docs/user-guide/01-getting-started.md", "docs/user-guide/02-providers.md", "docs/user-guide/03-projects-and-assignments.md", "docs/user-guide/04-workflow.md",
    "docs/user-guide/05-delivery.md", "docs/user-guide/06-limits-stopping-recovery.md", "docs/user-guide/07-remote-and-mobile.md", "docs/user-guide/08-troubleshooting.md", "docs/user-guide/09-project-storage.md",
    "docs/user-guide/README.md", "docs/user-guide/images/accept-password.png", "docs/user-guide/images/approvals.png", "docs/user-guide/images/archive.png",
    "docs/user-guide/images/archived.png", "docs/user-guide/images/assignment-created.png", "docs/user-guide/images/assignment-view.png", "docs/user-guide/images/blocked-retry.png",
    "docs/user-guide/images/consent.png", "docs/user-guide/images/delivery-verification.png", "docs/user-guide/images/delivery.png",
    "docs/user-guide/images/first-run.png",
    "docs/user-guide/images/halted.png", "docs/user-guide/images/isolation.png", "docs/user-guide/images/limits.png", "docs/user-guide/images/mobile-approvals.png",
    "docs/user-guide/images/mobile-decision.png", "docs/user-guide/images/mobile-delivery.png", "docs/user-guide/images/mobile-halted.png", "docs/user-guide/images/mobile-navigation.png",
    "docs/user-guide/images/new-assignment.png", "docs/user-guide/images/new-project-blueprint.png", "docs/user-guide/images/new-project.png", "docs/user-guide/images/nexus-settings.png",
    "docs/user-guide/images/overview.png", "docs/user-guide/images/pairing.png", "docs/user-guide/images/plan-approval.png", "docs/user-guide/images/project-created.png",
    "docs/user-guide/images/project-menu.png", "docs/user-guide/images/project-settings.png", "docs/user-guide/images/project-storage.png", "docs/user-guide/images/provider-runs.png", "docs/user-guide/images/providers.png",
    "docs/user-guide/images/result-approval.png", "docs/user-guide/images/role-dialog.png", "docs/user-guide/images/role-effort-list.png", "docs/user-guide/images/role-model-list.png",
    "docs/user-guide/images/role-ready.png", "docs/user-guide/images/roles-configured.png", "docs/user-guide/images/security-sessions.png",
    "docs/user-guide/images/wizard-consent.png", "docs/user-guide/images/wizard-find.png", "docs/user-guide/images/wizard-ready-partial.png", "docs/user-guide/images/wizard-ready-skipped.png", "docs/user-guide/images/wizard-scan.png", "docs/user-guide/images/wizard-settings.png", "docs/user-guide/images/wizard-setup.png", "docs/user-guide/images/wizard-team.png", "docs/user-guide/images/window-controls.png", "docs/user-guide/images/window-maximised.png",
    "tools/guide-screenshots.ts", "tools/guide-shots.ts",
    "docs/providers.md", "docs/integrity.md", "docs/privacy.md", "docs/troubleshooting.md", "docs/dependencies.md", "docs/release-notes.md", "docs/release-checklist.md",
    ".github/ISSUE_TEMPLATE/bug_report.md", ".github/ISSUE_TEMPLATE/feature_request.md", ".github/pull_request_template.md",
  ],
  licence: ["LICENSE"],
  // The offline tooling of a trial that was never run: the sheet it writes would call a real model with the user's own
  // sign-in and none of NEXUS's isolation.
  withheld: ["src/trial", "test/trial", "testkit/trial"],
};
