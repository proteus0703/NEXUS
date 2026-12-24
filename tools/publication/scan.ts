/**
 * What may not leave in a publication candidate (NEXUS-07 §12): the owner's names and addresses, this computer's name,
 * folders and facts, anything shaped like a credential, and files that hold records or pictures. No personal text is
 * written here: it is gathered on the computer that runs the scan (facts.ts).
 *
 * It recognises shapes and known strings. A secret without a recognisable shape, or a private fact nobody named, passes:
 * the candidate is still to be read by a person. A finding carries the place and a hash of what matched, never the text.
 */
import { createHash } from "node:crypto";

export interface GitIdentity { name: string; email: string }

export interface MachineFacts {
  gitIdentities: GitIdentity[];
  userName: string;
  homeDir: string;
  hostName: string;
  /** Folders of the private repository: the checkout, the main checkout and the folder that holds it. */
  privateRoots: string[];
  osRelease: string;
  cpuModel: string;
  /** Network and hardware addresses of this computer. */
  addresses: string[];
  /** Further words the owner does not want published. */
  denied: string[];
}

export interface Needle { rule: "person" | "private-path" | "machine" | "denied-word"; text: string }
export interface Finding { file: string; line: number; rule: string; sha256: string }
/** A match a person has looked at and found to be invented. It covers one text, under one rule, in one file. */
export interface Reviewed { file: string; rule: string; sha256: string; why: string }

/** Words that name no one. A part of a name that is one of these is not looked for on its own. */
const GENERIC = new Set([
  "user", "admin", "administrator", "owner", "root", "runner", "guest", "default", "public", "home", "local", "localhost",
  "desktop", "laptop", "server", "workstation", "host", "nexus", "test", "dev", "max", "min", "may", "will", "mark", "art",
]);
/** Domains set aside for examples and private use: an address there belongs to nobody. */
const RESERVED = /(?:^|\.)(?:invalid|test|example|localhost|internal)$|(?:^|\.)example\.(?:com|net|org)$/i;
/** The invented people of the tests and documents, as they appear in a profile folder. */
const PLACEHOLDERS = new Set(["someone", "somebody", "zed", "zquill", "owner", "example", "user", "username", "you", "me", "name", "nexus", "public", "default"]);

const domainOf = (email: string): string => email.slice(email.lastIndexOf("@") + 1);
const slashes = (s: string): string => s.replace(/[\\/]+/g, "/").toLowerCase();

export function needlesFrom(facts: MachineFacts): Needle[] {
  const found = new Map<string, Needle>();
  const add = (rule: Needle["rule"], text: string, shortest: number): void => {
    const wanted = text.trim().toLowerCase();
    if (wanted.length >= shortest && !GENERIC.has(wanted)) found.set(`${rule} ${wanted}`, { rule, text: wanted });
  };
  const words = (text: string, separators: RegExp): void => { for (const word of text.split(separators)) add("person", word, 3); };

  for (const { name, email } of facts.gitIdentities) {
    // An identity at a reserved domain is a tool's, not a person's.
    if (email.includes("@") && (RESERVED.test(domainOf(email)) || !domainOf(email).includes("."))) continue;
    add("person", name, 3);
    words(name, /\s+/);
    add("person", email, 3);
    add("person", email.split("@")[0] ?? "", 4);
  }
  add("person", facts.userName, 3);
  words(facts.userName, /\s+/);
  add("person", facts.homeDir.split(/[\\/]+/).filter(Boolean).pop() ?? "", 3);
  add("person", facts.hostName, 3);
  for (const part of facts.hostName.split(/[-_.]+/)) add("person", part, 4);

  for (const root of facts.privateRoots) {
    const path = slashes(root).replace(/\/$/, "");
    add("private-path", path, 3);
    const drive = /^([a-z]):(\/.+)$/.exec(path);
    if (drive) for (const spelling of [`/mnt/${drive[1]}${drive[2]}`, `/${drive[1]}${drive[2]}`]) add("private-path", spelling, 3);
  }
  add("machine", facts.osRelease, 6);
  add("machine", facts.cpuModel, 8);
  for (const address of facts.addresses) add("machine", address, 7);
  for (const word of facts.denied) add("denied-word", word, 3);
  return [...found.values()];
}

const WORD = /[a-z0-9]/;
/** Where `needle` stands in `text` at all. */
function* within(text: string, needle: string): Generator<number> {
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) yield at;
}

/** Where `needle` stands in `text` as a whole: not as a piece of a longer word. */
function* places(text: string, needle: string): Generator<number> {
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = text[at - 1] ?? " ", after = text[at + needle.length] ?? " ";
    if (!(WORD.test(before) && WORD.test(needle[0]!)) && !(WORD.test(after) && WORD.test(needle[needle.length - 1]!))) yield at;
  }
}

/* Every repeat below has an upper bound: the text is chosen by whoever wrote the file. */
const SHAPES: ReadonlyArray<readonly [string, RegExp]> = [
  ["secret.private-key", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g],
  ["secret.token", /\b(?:gh[pousr]_[A-Za-z0-9]{16,255}|github_pat_[A-Za-z0-9_]{16,255}|sk-[A-Za-z0-9_-]{16,255}|sk_live_[A-Za-z0-9]{16,255}|AKIA[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{30,255}|xox[baprs]-[A-Za-z0-9-]{10,255}|glpat-[A-Za-z0-9_-]{20,255}|npm_[A-Za-z0-9]{30,255}|hf_[A-Za-z0-9]{30,255})/g],
  ["secret.bearer", /\bBearer[ \t]{1,4}[A-Za-z0-9._~+/-]{16,512}/g],
  ["secret.url", /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@'"`<>]{1,200}:[^\s/@'"`<>]{1,200}@/gi],
  ["secret.assignment", /(?:password|passwd|passphrase|secret|token|api[_-]?key|client[_-]?secret)["']?\s{0,4}[:=]\s{0,4}(["'`])(?:(?!\1)[^\s$\\]){8,200}\1/gi],
];
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
const PROFILES: readonly RegExp[] = [
  /\b[A-Za-z]:[\\/]{1,8}[Uu]sers[\\/]{1,8}([^\\/\s"'`,;)|]{1,64})/g,
  /(?<![\w.:])\/(?:mnt\/[a-z]\/|[a-z]\/)?(?:Users|home)\/([^\\/\s"'`,;)|]{1,64})/g,
];

/** A token of three dotted parts, the first of which opens like an encoded JSON object. Looked for run by run. */
function* webTokens(line: string): Generator<string> {
  for (const [run] of line.matchAll(/[A-Za-z0-9_.-]+/g)) {
    const parts = run.split(".");
    for (let i = 0; i + 2 < parts.length; i++) {
      const head = parts[i]!.indexOf("eyJ");
      if (head >= 0 && parts[i]!.length - head >= 11 && parts[i + 1]!.length >= 8 && parts[i + 2]!.length >= 8) yield `${parts[i]!.slice(head)}.${parts[i + 1]}.${parts[i + 2]}`;
    }
  }
}

function* matches(line: string, needles: readonly Needle[]): Generator<readonly [string, string]> {
  const lower = line.toLowerCase();
  const paths = slashes(line);
  for (const needle of needles) {
    const text = needle.rule === "private-path" ? paths : lower;
    // A word the owner named is looked for wherever it stands, inside a longer one too.
    for (const at of needle.rule === "denied-word" ? within(text, needle.text) : places(text, needle.text)) yield [needle.rule, text.slice(at, at + needle.text.length)];
  }
  for (const [rule, shape] of SHAPES) for (const [match] of line.matchAll(shape)) yield [rule, match];
  for (const token of webTokens(line)) yield ["secret.jwt", token];
  if (line.includes("@")) for (const [address] of line.matchAll(EMAIL)) if (!RESERVED.test(domainOf(address))) yield ["email", address];
  for (const profile of PROFILES) {
    for (const [match, who] of line.matchAll(profile)) {
      if (!/^[<$%.*[{]/.test(who!) && !PLACEHOLDERS.has(who!.toLowerCase())) yield ["profile-path", match];
    }
  }
}

/** Kinds that hold records, keys, pictures or programs. None belongs in a source tree given out. */
const KINDS = /\.(?:db|db-wal|db-shm|db-journal|sqlite|sqlite3|log|tmp|bak|pem|key|pfx|p12|env|png|jpe?g|gif|webp|bmp|ico|zip|7z|tar|gz|exe|dll|pdf|har|dmp)$/i;

export const hashOf = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** The findings of one file. Line 0 is the file itself: its name or its kind. */
export function scanFile(file: string, bytes: Buffer, needles: readonly Needle[]): Finding[] {
  const found = new Map<string, Finding>();
  const add = (line: number, rule: string, text: string): void => {
    const finding = { file, line, rule, sha256: hashOf(text) };
    found.set(`${line} ${rule} ${finding.sha256}`, finding);
  };
  if (KINDS.test(file)) add(0, "file-kind", file);
  for (const [rule, text] of matches(file, needles)) add(0, rule, text);
  if (bytes.includes(0)) add(0, "binary", file);
  else bytes.toString("utf8").split("\n").forEach((line, i) => { for (const [rule, text] of matches(line, needles)) add(i + 1, rule, text); });
  return [...found.values()];
}

/** What is left after the reviewed matches, and the reviews that matched nothing. */
export function applyExceptions(findings: readonly Finding[], reviewed: readonly Reviewed[]): { findings: Finding[]; unused: Reviewed[] } {
  const used = new Set<Reviewed>();
  const left = findings.filter((f) => {
    const review = reviewed.find((r) => r.file === f.file && r.rule === f.rule && r.sha256 === f.sha256);
    if (review) used.add(review);
    return !review;
  });
  return { findings: left, unused: reviewed.filter((r) => !used.has(r)) };
}
