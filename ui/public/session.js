// @ts-check
// The access key (NEXUS-05). Agents can run programs on this machine, so the page no longer carries the server's token.
// The key arrives in the fragment of the address NEXUS prints in its terminal, which is never sent to any server, and is
// taken out of the address at once.
//
// What a browser keeps (requirement B3), so that closing it signs nobody out, and nothing else: the access key, the
// signed-in owner's session token (NEXUS-06), the token of a paired remote device (requirement B1) and which assignment was
// open. Never a password. This is the one browser file allowed to use storage (test/ui/static.test.ts).

const NAME = "nexus-access-key";
/** The identity of the address this page was opened from, held until the NEXUS answering shows it holds it. @type {string | null} */
let addressed = null;
/** The identity that was shown, for a browser that will not keep it. @type {string | null} */
let shown = null;
const IN_ADDRESS = /^#key=([0-9a-f]{64})(?:&id=([A-Za-z0-9_-]{87}))?$/;

/**
 * The key from the address, or the one kept. An identity this browser already keeps is never replaced by an address: a link
 * or a redirect could carry another's, and what is typed would then be sealed to it. Such an address is not used at all,
 * and `refused` is told. Replacing it is the owner's, by clearing this site's data in the browser.
 * @param {{ hash: string, pathname: string }} location
 * @param {{ replaceState(data: unknown, title: string, url: string): void }} history
 * @param {{ getItem(name: string): string | null, setItem(name: string, value: string): void }} storage
 * @param {() => void} [refused]
 * @returns {string | null}
 */
export function takeKey(location, history, storage, refused) {
  const [, found, identity] = IN_ADDRESS.exec(location.hash) ?? [];
  if (found !== undefined) {
    history.replaceState(null, "", location.pathname);
    let held = shown;
    try { held = storage.getItem(IDENTITY) ?? shown; } catch { /* only what this page load was shown */ }
    if (identity !== undefined && held !== null && identity !== held) refused?.();
    else {
      addressed = identity ?? addressed;
      try { storage.setItem(NAME, found); } catch { /* this page load still has it */ }
      return found;
    }
  }
  try { return storage.getItem(NAME); } catch { return null; }
}

/** This browser's own storage, or nothing where it is refused. @param {Window} win */
function storageOf(win) {
  /** It keeps nothing, and says so, so that the caller keeps it in memory. */
  const none = { getItem: () => null, setItem: () => { throw new Error("no storage"); }, removeItem: () => {} };
  try { return win.localStorage; } catch { return none; }
}

/**
 * A sign-in kept while this browser held no identity (from a version before there was one) could only be sent to whatever
 * identity the next address happened to name. It is dropped instead, and the owner signs in again, or pairs again. Over
 * HTTPS the certificate says who answers before anything is sent, so there it is kept.
 * @param {Window} win
 */
function dropUnplaced(win) {
  if (shown !== null || win.location.protocol === "https:") return;
  const storage = storageOf(win);
  try {
    if (storage.getItem(IDENTITY) !== null) return;
    storage.removeItem(SESSION);
    storage.removeItem(DEVICE);
  } catch { /* what cannot be read cannot be sent either */ }
}

/** The key for this page, from its address or from before. @param {Window} win @param {() => void} [refused] @returns {string | null} */
export function accessKey(win, refused) {
  dropUnplaced(win);
  return takeKey(win.location, win.history, storageOf(win), refused);
}

const SESSION = "nexus-session";
const DEVICE = "nexus-device";
const VIEW = "nexus-view";
const IDENTITY = "nexus-identity";

/**
 * One kept value: in this browser's storage, or in memory for this page load where storage is refused.
 * @param {Window} win @param {string} name @returns {{ get(): string | null, set(value: string): void, clear(): void }}
 */
function slot(win, name) {
  const storage = storageOf(win);
  /** @type {string | null} */
  let kept = null;
  return {
    get() { try { return storage.getItem(name) ?? kept; } catch { return kept; } },
    // Memory only where storage will not take it: what storage no longer has is gone.
    set(value) { try { storage.setItem(name, value); kept = null; } catch { kept = value; } },
    clear() { kept = null; try { storage.removeItem(name); } catch { /* nothing was stored */ } },
  };
}

/** Where auth.js keeps the session token. @param {Window} win */
export const sessionStore = (win) => slot(win, SESSION);
/** Where auth.js keeps what shows this browser was paired from another computer. @param {Window} win */
export const deviceStore = (win) => slot(win, DEVICE);
/**
 * The public key of the NEXUS this browser belongs to (channel.js). From the printed address, or over HTTPS the first time;
 * set only once the NEXUS answering has shown it holds it.
 * @param {Window} win
 */
export const identityStore = (win) => {
  const kept = slot(win, IDENTITY);
  return { get: () => kept.get() ?? addressed, set: (/** @type {string} */ value) => { shown = value; kept.set(value); } };
};
/** Which assignment was open, so that reopening the browser returns to it. @param {Window} win */
export const viewStore = (win) => slot(win, VIEW);
