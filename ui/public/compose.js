// @ts-check
// Composing a message: the unsent draft of each agent in each assignment, the keys that send it, and the files chosen to go
// with it. Pure and in memory only: nothing is stored, read, uploaded or sent. A chosen file is only ever described (name,
// size, kind); the file object itself is held so that an image can be previewed, and is dropped when the draft is cleared.

/** @typedef {"markdown" | "text" | "source" | "json" | "pdf" | "docx" | "image"} AttachmentKind */
/** @typedef {{ name: string, size: number, type: string, lastModified: number }} FileLike */
/** @typedef {{ id: number, name: string, size: number, kind: AttachmentKind, file: FileLike }} Attachment */
/** @typedef {{ name: string, size: number, kind: AttachmentKind }} AttachmentInfo */
/** @typedef {{ text: string, files: Attachment[] }} Draft */

export const MAX_MESSAGE = 4000;
export const ATTACH_LIMITS = { files: 10, bytes: 25 * 1024 * 1024 };

/** @type {Array<[AttachmentKind, string[]]>} */
const EXTENSIONS = [
  ["markdown", ["md", "markdown"]],
  ["text", ["txt", "log"]],
  ["source", ["c", "h", "cpp", "hpp", "cs", "java", "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "php", "swift", "kt", "scala", "sh", "ps1", "bat", "sql", "html", "css", "scss", "xml", "svg", "yaml", "yml", "toml", "ini", "csv"]],
  ["json", ["json", "jsonl"]],
  ["pdf", ["pdf"]],
  ["docx", ["docx"]],
  ["image", ["png", "jpg", "jpeg", "gif", "webp", "bmp"]],
];

/** What the file picker offers first. A dropped file is still checked by name. */
export const ACCEPT = EXTENSIONS.flatMap(([, list]) => list.map((e) => `.${e}`)).join(",");

/** By the file's name only: nothing inside it is read. @param {string} name @returns {AttachmentKind | null} */
export function attachmentKind(name) {
  const dot = name.lastIndexOf(".");
  if (dot < 1) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return EXTENSIONS.find(([, list]) => list.includes(extension))?.[0] ?? null;
}

/** @param {number} bytes */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const [unit, size] = bytes < 1024 * 1024 ? ["KB", bytes / 1024] : ["MB", bytes / (1024 * 1024)];
  return `${Math.round(size * 10) / 10} ${unit}`;
}

/** @param {string} projectId @param {string} assignmentId @param {string} role */
export const draftKey = (projectId, assignmentId, role) => `${projectId}/${assignmentId}/${role}`;

/** @param {{ key: string, shiftKey: boolean, isComposing: boolean }} e @returns {"send" | "newline" | null} */
export function composerKey(e) {
  if (e.key !== "Enter" || e.isComposing) return null;
  return e.shiftKey ? "newline" : "send";
}

/** Unsent drafts for this browser tab. */
export function createDrafts() {
  /** @type {Map<string, Draft>} */
  const all = new Map();
  let ids = 0;
  /** @param {string} key @returns {Draft} */
  const get = (key) => all.get(key) ?? { text: "", files: [] };
  return {
    get,
    /** @param {string} key @param {string} text */
    setText(key, text) { all.set(key, { ...get(key), text }); },
    /** @param {string} key @param {FileLike[]} incoming */
    addFiles(key, incoming) {
      const files = [...get(key).files];
      /** @type {Array<{ name: string, reason: string }>} */
      const rejected = [];
      for (const file of incoming) {
        const kind = attachmentKind(file.name);
        const refuse = (/** @type {string} */ reason) => { rejected.push({ name: file.name, reason }); };
        if (!kind) refuse("This file type is not supported.");
        else if (file.size > ATTACH_LIMITS.bytes) refuse(`Larger than ${formatSize(ATTACH_LIMITS.bytes)}.`);
        else if (files.some((f) => f.name === file.name && f.size === file.size && f.file.lastModified === file.lastModified)) refuse("Already attached.");
        else if (files.length >= ATTACH_LIMITS.files) refuse(`Only ${ATTACH_LIMITS.files} files fit in one message.`);
        else files.push({ id: ++ids, name: file.name, size: file.size, kind, file });
      }
      all.set(key, { ...get(key), files });
      return { rejected };
    },
    /** @param {string} key @param {number} id */
    removeFile(key, id) { all.set(key, { ...get(key), files: get(key).files.filter((f) => f.id !== id) }); },
    /** @param {string} key */
    clear(key) { all.delete(key); },
    /** Carries a draft over to another conversation, unless one is already being written there. @param {string} from @param {string} to */
    move(from, to) {
      const draft = all.get(from);
      const there = get(to);
      if (!draft || there.text !== "" || there.files.length > 0) return;
      all.set(to, draft);
      all.delete(from);
    },
  };
}

/**
 * The simulated submission: it succeeds or says why not, and only success clears the draft.
 * @param {ReturnType<typeof createDrafts>} drafts @param {string} key @param {boolean} ready whether there is an assignment to hold the message
 * @returns {{ ok: true, text: string, files: AttachmentInfo[] } | { ok: false, reason: string }}
 */
export function submitDraft(drafts, key, ready) {
  const draft = drafts.get(key);
  const text = draft.text.trim();
  if (text === "" && draft.files.length === 0) return { ok: false, reason: "" };
  if (!ready) return { ok: false, reason: "There is no assignment to hold this message yet. Your draft is kept." };
  if (text.length > MAX_MESSAGE) return { ok: false, reason: `The message is too long (${text.length} of ${MAX_MESSAGE} characters). Your draft is kept.` };
  const files = draft.files.map((f) => ({ name: f.name, size: f.size, kind: f.kind }));
  drafts.clear(key);
  return { ok: true, text, files };
}
