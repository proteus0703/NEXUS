/**
 * The Windows credential store: one file per credential, protected with DPAPI (current user) by native/vault.cs.
 *
 * What it protects against: other Windows accounts, a copied or committed data folder, a disk read on another computer.
 * It does NOT protect against programs running as the same Windows user, which includes programs written by
 * agents unless the operating system confines them away from both the files and DPAPI. Do not store a real credential
 * on a computer where unconfined agent programs run.
 *
 * The helper is compiled from source into a new folder under var/ the first time each NEXUS process needs it, so a
 * binary left behind by someone else is never run.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NexusError } from "../errors.ts";
import { baseEnv, ProcessSupervisor, type ProcessSpec } from "../execution/process.ts";
import { GuardedStore, notFound } from "./guarded.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = join(REPO, "native", "vault.cs");
const SYSTEM_ROOT = process.env.SystemRoot ?? "C:\\Windows";
const COMPILER = join(SYSTEM_ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
/** The process supervisor files every process under an owner; this one is NEXUS itself, not a project or an agent. */
const OWNER: ProcessSpec["owner"] = { projectId: "nexus:vault", assignmentId: "-", runId: "-", role: "architect" };

const unavailable = (why: string): NexusError => new NexusError("CREDENTIAL_STORE_UNAVAILABLE", `the Windows credential store cannot be used: ${why}`);

export class DpapiCredentialStore extends GuardedStore {
  readonly backend = "windows-dpapi";
  #dir: string;
  #build: string;
  #supervisor: ProcessSupervisor;
  #helper: Promise<string> | null = null;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(opts: { dir: string; nativeDir?: string; supervisor?: ProcessSupervisor }) {
    super();
    this.#dir = opts.dir;
    this.#build = join(opts.nativeDir ?? join(REPO, "var", "native"), `vault-${randomBytes(8).toString("hex")}`);
    this.#supervisor = opts.supervisor ?? new ProcessSupervisor();
  }

  /** Removes the compiled helper. The stored credentials stay. */
  close(): void {
    this.#helper = null;
    try { rmSync(this.#build, { recursive: true, force: true }); } catch { /* still running; it is in an ignored folder */ }
  }

  protected async write(name: string, value: string): Promise<void> {
    const blob = await this.#run("protect", name, Buffer.from(value, "utf8"));
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.#file(name)}.new`;
    writeFileSync(temporary, blob, { mode: 0o600 });
    renameSync(temporary, this.#file(name));
  }

  protected async exists(name: string): Promise<boolean> {
    return existsSync(this.#file(name));
  }

  protected async remove(name: string): Promise<boolean> {
    if (!existsSync(this.#file(name))) return false;
    rmSync(this.#file(name), { force: true });
    return true;
  }

  protected async read(name: string): Promise<string> {
    if (!existsSync(this.#file(name))) throw notFound(name);
    return (await this.#run("unprotect", name, readFileSync(this.#file(name)))).toString("utf8");
  }

  /** The prefix keeps a name such as "con" from meaning a Windows device. */
  #file(name: string): string {
    return join(this.#dir, `credential-${name}.dpapi`);
  }

  #compiled(): Promise<string> {
    this.#helper ??= this.#compile().catch((e: unknown) => { this.#helper = null; throw e; });
    return this.#helper;
  }

  async #compile(): Promise<string> {
    if (process.platform !== "win32" || !existsSync(COMPILER)) throw unavailable("the .NET Framework C# compiler is not present");
    mkdirSync(this.#build, { recursive: true });
    const exe = join(this.#build, "vault.exe");
    const done = await this.#supervisor.start({
      executable: COMPILER, args: ["/nologo", "/target:exe", "/optimize+", "/warnaserror+", "/reference:System.Security.dll", `/out:${exe}`, SOURCE],
      cwd: this.#build, env: baseEnv(this.#build), owner: OWNER, kind: "tool", timeoutMs: 60_000,
    }).done;
    if (done.outcome !== "exited" || done.exitCode !== 0 || !existsSync(exe)) throw unavailable(`the helper did not compile (${done.stdout.slice(0, 500)})`);
    return exe;
  }

  /** One helper at a time: the supervisor caps how many processes one owner may run. */
  #run(mode: "protect" | "unprotect", name: string, input: Buffer): Promise<Buffer> {
    const next = this.#tail.then(async () => {
      const helper = await this.#compiled();
      const child = this.#supervisor.start({
        executable: helper, args: [mode, name], cwd: this.#build, env: baseEnv(this.#build), owner: OWNER, kind: "tool", timeoutMs: 30_000, pipes: true,
      });
      const chunks: Buffer[] = [];
      child.fromChild?.on("data", (c) => chunks.push(c));
      child.toChild?.write(input.toString("base64"));
      child.toChild?.end();
      const done = await child.done;
      const output = Buffer.from(Buffer.concat(chunks).toString("ascii"), "base64");
      if (done.outcome !== "exited" || done.exitCode !== 0 || output.length === 0) {
        const why = `Windows could not ${mode} the credential ${name}`;
        throw mode === "unprotect" ? new NexusError("CREDENTIAL_UNREADABLE", `${why}; the file is damaged or belongs to another account or name`) : unavailable(why);
      }
      return output;
    });
    this.#tail = next.catch(() => undefined);
    return next;
  }
}
