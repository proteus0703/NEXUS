/**
 * Standard Mode (NEXUS-13): what NEXUS says, in words, before it lets a provider's own tools act on a computer, and the
 * exact act the owner performs to accept it. Pure data. Changing any word changes the digest, which invalidates every
 * earlier acknowledgement: an old acceptance never covers a new disclosure.
 *
 * Standard Mode inherits the provider's own security: NEXUS does not add an operating-system boundary, and it says so.
 */
import { digestOf } from "../digest.ts";

export const STANDARD_DISCLOSURE = {
  version: "standard-3",
  title: "Standard Mode: what NEXUS does and does not protect",
  /** What is true, stated without softening. */
  limitations: [
    "Standard Mode has no independently verified operating-system isolation. NEXUS does not confine what the provider's program reads, writes, runs or sends.",
    "The provider's own tools act as your Windows account, with ordinary (not administrator) rights. They can read and change everything that account can, including files outside the project.",
    "Commands, tests and builds the provider runs are programs on your computer. A mistaken or malicious command, or a hostile project dependency, can do what any program you run can do.",
    "Network access is not restricted by NEXUS or the operating system. The provider's program and anything it runs can reach the internet.",
    "Your provider sign-in is kept by the provider's own program in your user profile. NEXUS never reads, copies or stores it, and does not protect it from programs that run as you.",
    "The provider's own permission and approval prompts stay in force and are never switched off by NEXUS. What you approve in them is your decision, and NEXUS records that you were asked. In the mode that accepts edits, the provider accepts file edits without asking.",
    "A tool rule with a scope, such as Bash(npm test:*), is enforced by the provider's own program. NEXUS checks and records only the tool's name, so it does not itself confirm that a command stayed within the scope.",
    "When any Bash rule is approved, the provider's program also runs its own built-in set of read-only commands (such as ls, cat, grep, find and read-only forms of git) without a rule of their own, inside the project's folders. Leaving a command out of your rules does not stop them. The provider's own rules are of three kinds, which it reads in this order: deny, then ask, then allow. A deny rule refuses a matching command in every mode. An ask rule makes the provider ask before a matching command; in the mode that never asks (dontAsk), a command that would be asked about is refused. An allow rule lets a matching command run without asking, and cannot make an exception to a deny rule. NEXUS passes the provider the allow rules of this connection, and deny rules only for the writing tools of a role that reads; it passes no ask rule. Deny and ask rules in the provider's own settings files stay in force. All of this is the provider's behaviour, and NEXUS neither adds to it nor narrows it.",
    "NEXUS's limits (time, turns, estimated cost, pause, halt) are checked from the program's own reports and from NEXUS's own clock. A cost is the provider's estimate, not a bill, and a run can cost more than reported.",
    "The records NEXUS keeps are not tamper-evident against anyone who can change its files.",
    "On native Windows the provider's own command sandbox is not available.",
  ],
  recommendations: [
    "Watch the work while it runs, and use pause and emergency stop when something looks wrong.",
    "Keep backups, and keep every project under version control, so that any change can be undone.",
    "Use projects you trust, on a computer you trust. Do not put secrets in a project folder.",
    "Keep usage credits and automatic top-up at the provider turned off unless you want to pay for more.",
  ],
  outOfScope: [
    "Corporate or shared computers, sensitive customer data, and security-critical systems are outside what Standard Mode is for.",
  ],
  /** Typed exactly, so that the acceptance is a deliberate act and not a click. */
  phrase: "I understand and accept these risks",
} as const;

/** The identity of this exact disclosure. A connection that runs the provider's own tools carries it. */
export const standardDisclosureDigest = (): string => digestOf(STANDARD_DISCLOSURE);

export interface RiskAcknowledgement { disclosure: string; phrase: string }

/** Why an acknowledgement does not count, or null when it does. The phrase must match exactly, character for character. */
export function acknowledgementProblem(a: unknown): string | null {
  if (typeof a !== "object" || a === null) return "the risks of Standard Mode have not been acknowledged";
  const given = a as Record<string, unknown>;
  if (given.disclosure !== standardDisclosureDigest()) return "the acknowledgement is not for the current Standard Mode disclosure: read it again";
  if (given.phrase !== STANDARD_DISCLOSURE.phrase) return `type the sentence "${STANDARD_DISCLOSURE.phrase}" exactly to acknowledge the risks`;
  return null;
}

/** What a screen shows: the disclosure, its identity, and the sentence to type. */
export const standardDisclosureView = (): { digest: string; title: string; limitations: readonly string[]; recommendations: readonly string[]; outOfScope: readonly string[]; phrase: string } => ({
  digest: standardDisclosureDigest(), title: STANDARD_DISCLOSURE.title, limitations: STANDARD_DISCLOSURE.limitations,
  recommendations: STANDARD_DISCLOSURE.recommendations, outOfScope: STANDARD_DISCLOSURE.outOfScope, phrase: STANDARD_DISCLOSURE.phrase,
});
