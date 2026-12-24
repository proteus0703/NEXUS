/**
 * The contract and guards of the credential store (NEXUS-06): where a provider credential would be kept. No credential is stored today, and nothing
 * in the web layer may accept or return one.
 *
 * There is deliberately no get(). A value exists only inside use(), which refuses to hand it back out, and every value
 * that passes through is registered with the store's redactor. These guard against mistakes in NEXUS's own code; code
 * that runs inside use() and means to keep the value can.
 */
import { NexusError } from "../errors.ts";
import { Redactor } from "../redact.ts";

export interface CredentialStore {
  readonly backend: "memory" | "windows-dpapi";
  set(name: string, value: string): Promise<void>;
  has(name: string): Promise<boolean>;
  /** False if there was nothing to delete. */
  delete(name: string): Promise<boolean>;
  /** Runs `fn` with the value. What `fn` returns or throws is checked so that the value does not travel with it. */
  use<T>(name: string, fn: (value: string) => T | Promise<T>): Promise<T>;
  /** Removes every value this store has handled from a piece of text. */
  redact(text: string): string;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const VALUE_MIN = 8;
export const VALUE_MAX = 8192;

const invalid = (message: string): NexusError => new NexusError("INVALID_INPUT", message);
export const notFound = (name: string): NexusError => new NexusError("CREDENTIAL_NOT_FOUND", `no credential named ${name} is stored`);

/** The checks and the guards, shared by every backend. A backend only reads, writes and removes. */
export abstract class GuardedStore implements CredentialStore {
  abstract readonly backend: CredentialStore["backend"];
  #redactor = new Redactor();

  protected abstract write(name: string, value: string): Promise<void>;
  protected abstract exists(name: string): Promise<boolean>;
  protected abstract remove(name: string): Promise<boolean>;
  protected abstract read(name: string): Promise<string>;

  async set(name: string, value: string): Promise<void> {
    this.#name(name);
    if (typeof value !== "string" || value.length < VALUE_MIN || value.length > VALUE_MAX) throw invalid(`a credential has ${VALUE_MIN} to ${VALUE_MAX} characters`);
    this.#redactor.register(value);
    await this.write(name, value);
  }

  async has(name: string): Promise<boolean> {
    this.#name(name);
    return this.exists(name);
  }

  async delete(name: string): Promise<boolean> {
    this.#name(name);
    return this.remove(name);
  }

  async use<T>(name: string, fn: (value: string) => T | Promise<T>): Promise<T> {
    this.#name(name);
    const value = await this.read(name);
    this.#redactor.register(value);
    let result: T;
    try {
      result = await fn(value);
    } catch (e) {
      // A new error, with no cause: the original may carry the value in its message, stack or properties.
      throw new NexusError("CREDENTIAL_USE_FAILED", this.#redactor.text(e instanceof Error ? e.message : String(e)));
    }
    let shown = "";
    try { shown = JSON.stringify(result) ?? ""; } catch { /* not serialisable, so it cannot be sent anywhere as it is */ }
    if (shown.includes(JSON.stringify(value).slice(1, -1))) throw new NexusError("CREDENTIAL_LEAK", "the result of using a credential contained the credential; it was discarded");
    return result;
  }

  redact(text: string): string {
    return this.#redactor.text(text);
  }

  #name(name: string): void {
    if (typeof name !== "string" || !NAME.test(name)) throw invalid("a credential name is 1 to 64 lower-case letters, digits, dots, dashes or underscores");
  }
}

/** For tests. Nothing survives the process. */
export class MemoryCredentialStore extends GuardedStore {
  readonly backend = "memory";
  #values = new Map<string, string>();
  protected async write(name: string, value: string): Promise<void> { this.#values.set(name, value); }
  protected async exists(name: string): Promise<boolean> { return this.#values.has(name); }
  protected async remove(name: string): Promise<boolean> { return this.#values.delete(name); }
  protected async read(name: string): Promise<string> {
    const value = this.#values.get(name);
    if (value === undefined) throw notFound(name);
    return value;
  }
}
