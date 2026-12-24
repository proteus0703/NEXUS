/**
 * The engine's per-user settings file, read and never written. Microsoft documents that an unknown or invalid line makes
 * wslc warn and use its built-in default, and the defaults give a container a name for the computer's loopback. So NEXUS
 * accepts only a small, exact form of the file and only when each thing it relies on is said outright.
 *
 * What this cannot show: that a session already running was started with these settings. The owner ends it after a change.
 */

/** The keys of the documented page, and `networkingMode`, which is only in the source. */
const SESSION_KEYS = ["cpuCount", "memorySize", "maxStorageSize", "storagePath", "defaultBindingAddress", "hostLoopback", "idleTimeout", "networkingMode"];
const TOP_KEYS = ["session", "credentialStore"];
const UNITS: Record<string, number> = { "": 1 / 1024 / 1024, B: 1 / 1024 / 1024, K: 1 / 1024, KB: 1 / 1024, M: 1, MB: 1, G: 1024, GB: 1024, T: 1024 * 1024, TB: 1024 * 1024 };

export type EngineSettings =
  | { ok: true; cpuCount: number; memoryMb: number; storageMb: number; storagePath?: string }
  | { ok: false; reason: string };

const sizeMb = (value: string): number | null => {
  const found = /^(\d{1,15})\s*([A-Za-z]{0,2})$/.exec(value);
  const unit = found && UNITS[found[2]!.toUpperCase()];
  const mb = found && unit ? Math.floor(Number(found[1]) * unit) : 0;
  return mb >= 1 ? mb : null;
};

export function checkEngineSettings(text: string | null): EngineSettings {
  const no = (reason: string): EngineSettings => ({ ok: false, reason: `the wslc settings are refused: ${reason}` });
  if (text === null) return no("there is no settings file that can be read, so every setting would be the default");
  const session = new Map<string, string>();
  const top = new Set<string>();
  let inSession = false;
  for (const [i, raw] of text.replace(/^\uFEFF/, "").split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    if (/^\s*(#.*)?$/.test(line)) continue;
    const found = /^( *)([A-Za-z]+):(?:[ ]+(.*?))?\s*$/.exec(line);
    if (!found) return no(`line ${i + 1} is not in the plain form NEXUS reads`);
    const [, indent, key] = found as unknown as [string, string, string];
    const value = (found[3] ?? "").replace(/(^|\s+)#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");
    if (indent === "") {
      if (!TOP_KEYS.includes(key)) return no(`line ${i + 1} sets ${key}, which NEXUS does not know`);
      if (top.has(key)) return no(`${key} is set twice`);
      top.add(key);
      inSession = key === "session";
      if (inSession && value !== "") return no(`line ${i + 1} is not in the plain form NEXUS reads`);
      continue;
    }
    if (!inSession) return no(`line ${i + 1} is indented under nothing NEXUS reads`);
    if (!SESSION_KEYS.includes(key)) return no(`line ${i + 1} sets ${key}, which NEXUS does not know`);
    if (session.has(key)) return no(`${key} is set twice`);
    session.set(key, value);
  }
  if (session.get("hostLoopback") !== "none") return no("session.hostLoopback must be none; its default lets a container reach this computer by name");
  if (session.get("defaultBindingAddress") !== "127.0.0.1") return no("session.defaultBindingAddress must be 127.0.0.1");
  const cpus = session.get("cpuCount") ?? "";
  if (!/^[1-9]\d{0,3}$/.test(cpus)) return no("session.cpuCount must be a number; its default is every processor");
  const memoryMb = sizeMb(session.get("memorySize") ?? "");
  if (memoryMb === null) return no("session.memorySize must be a size such as 4GB; its default is half the memory");
  const storageMb = sizeMb(session.get("maxStorageSize") ?? "");
  if (storageMb === null) return no("session.maxStorageSize must be a size such as 20GB; its default is 1TB");
  const storagePath = session.get("storagePath");
  return { ok: true, cpuCount: Number(cpus), memoryMb, storageMb, ...(storagePath && storagePath !== "default" ? { storagePath } : {}) };
}
