/**
 * Removes credential-shaped text before it is logged, stored as evidence or exported. This is a last line of defence, not
 * a guarantee: a secret with no recognisable shape passes unless its exact value is registered with `Redactor`.
 */

export const REDACTED = "[REDACTED]";

const SHAPES: RegExp[] = [
  // Provider and platform keys and tokens.
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // The demonstration environment's own owner credential.
  /\bsynthetic-ui-[0-9a-f]{32,}\b/g,
  // Private keys. JSON Web Tokens are handled below.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

const NAMES = "(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|authorization|set-cookie|cookie|credential|nexus_session|nexus-(?:session|step-up|ui-token)|session[_-]?(?:id|key))";
/** A quoted value is taken to its closing quote, spaces and all; in JSON written inside a string, to the next backslash. */
const QUOTED = new RegExp(`(${NAMES}["']?\\s*[:=]\\s*)(["'])(?!\\[REDACTED\\])(?:\\\\.|(?!\\2)[^\\\\\\r\\n]){4,}(?=\\2)`, "gi");
const ESCAPED = new RegExp(`(${NAMES}\\\\*"?\\s*[:=]\\s*\\\\+")(?!\\[REDACTED\\])(?:\\\\\\\\\\\\"|\\\\\\\\|\\\\[^"\\\\\\r\\n]|[^\\\\"\\r\\n]){4,}`, "gi");
/** Environment-style names such as DB_PASS or SMTP_PWD. Capitals only: "pass" alone is an ordinary word. */
const ENV_QUOTED = /\b((?:[A-Z][A-Z0-9]*_)+(?:PASS|PWD|PASSPHRASE)\s*=\s*)(["'])(?!\[REDACTED\])(?:\\.|(?!\2)[^\\\r\n]){4,}(?=\2)/g;
const ENV_PASSWORD = /\b((?:[A-Z][A-Z0-9]*_)+(?:PASS|PWD|PASSPHRASE)\s*=\s*["']?)(?!\[REDACTED\])[^\s"',;&}]{4,}/g;
/** `name: value`, `name=value` and `"name": "value"` for names that hold secrets; the name is kept. */
const ASSIGNED = /((?:password|passwd|secret|api[_-]?key|access[_-]?key|token|authorization|set-cookie|cookie|credential|nexus_session|nexus-(?:session|step-up|ui-token)|session[_-]?(?:id|key))["']?\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+)?["']?)(?!\[REDACTED\]|(?:Bearer|Basic|Token|ApiKey|Digest)\s)[^\s"',;&}]{4,}/gi;
/**
 * An HTTP header that carries a secret, on a line of its own or given to a command with -H: the whole value goes, however
 * many parts it has. A scheme word is kept. A quoted value is left to the rules above, and a line that ends as code does
 * (with a comma or an opening bracket) to the rule for assignments.
 *
 * What follows the blanks may not be a blank: without that, the look for the line's end was tried again after every one of
 * them, which took seconds for one long line. A value of several parts has a digit or "=" in it; a line of prose that only
 * starts like a header mostly has neither.
 *
 * A line ends here wherever "^" finds a new one, at U+2028 and U+2029 too: a class that stopped only at CR and LF read to
 * the end of the text from the start of every such line.
 */
const SCHEMES = "Bearer|Basic|Digest|Token|ApiKey|Key|Bot|Splunk|SharedKey|SSWS|Negotiate|NTLM|AWS4-HMAC-SHA256";
const SCHEME = `(?:(?:${SCHEMES})[ \\t]+)?`;
const SECRET_HEADER = "(?:(?:Proxy-)?Authorization|(?:Set-)?Cookie)";
const IN_LINE = "[^\\r\\n\\u2028\\u2029]";
const HEADER_LINE = new RegExp(`^([ \\t]*(?:[<>][ \\t]+)?${SECRET_HEADER}[ \\t]*:[ \\t]*${SCHEME})(?![ \\t]|\\[REDACTED\\]|["'])(?!${IN_LINE}*[,{(][ \\t]*$)(?=${IN_LINE}*[0-9=])${IN_LINE}{4,}$`, "gim");
const HEADER_ARGUMENT = new RegExp(`((?:-H|--header)[ \\t=]*(["'])${SECRET_HEADER}[ \\t]*:[ \\t]*${SCHEME})(?![ \\t]|\\[REDACTED\\])(?:(?!\\2)[^\\r\\n]){4,}`, "gi");
/** A scheme word after Authorization, wherever it is written: what follows it is the secret. */
const SCHEMED = new RegExp(`(Authorization["']?[ \\t]*[:=][ \\t]*["']?(?:${SCHEMES})[ \\t]+)(?!\\[REDACTED\\])[^\\s"',;&}]{4,}`, "gi");
/** The signature of a signed request. */
const SIGNATURE = /(\bSignature=)[A-Za-z0-9+/=%_-]{16,}/gi;
/**
 * Several cookies, wherever they are written: a first name and value, and every one that follows a ";".
 *
 * A match may be the first name alone, or it and its value with nothing after them. It is then left as it is, and the
 * search goes on behind it instead of starting again at each "Cookie:" inside it, which took quadratic time. Only a
 * header word at its very end can reach further, so the search goes on just before that.
 */
const COOKIE_HEADER = "(?:Set-)?Cookie[\"']?[ \\t]*:[ \\t]*";
const COOKIES = new RegExp(`(${COOKIE_HEADER})(?!\\[REDACTED\\])[^\\s=;"']+(?:=[^;\\s"']*((?:[ \\t]*;[ \\t]*[^\\s=;"']+(?:=[^;\\s"']*)?)*))?`, "gi");
const LONGEST_HEADER_WORD = "Set-Cookie".length;
/** The last item of a list, when it has no value of its own: it may be the name of what follows, as in "; token: x". */
const LAST_ITEM = /;[ \t]*[^\s=;"']+=?$/;
/** What stands between such a name and its value; the ":" or "=" is in the name already when it ends with one. */
const NAMING = /["']?[ \t]*[:=][ \t]*(?:(?:Bearer|Basic|Token|ApiKey|Digest)[ \t]+)?/y;
const NAMED_ALREADY = /(?:["']?[ \t]*[:=])?[ \t]*(?:(?:Bearer|Basic|Token|ApiKey|Digest)[ \t]+)?/y;

/** The same rule at one place only, to see that a list begins there. */
const NEXT_LIST = new RegExp(COOKIES.source, "iy");

/*
 * The forms NEXUS-08 recorded as still passing. Each takes only what stands after something that says a password follows.
 */
/** An argument list in YAML: the item after "-u" or "--user". */
const YAML_USER = /^([ \t]*-[ \t]+(["']?)(?:-u|--(?:proxy-)?user)\2[ \t]*\r?\n(?:[ \t]*#[^\r\n]{0,400}\r?\n){0,8}[ \t]*-[ \t]+["']?[^\s:"']{1,64}:)(?!\[REDACTED\])[^\s"']{4,}/gm;
/** A user and password given to any command that is also given a web address: curl under another name. */
const WRAPPED_USER = /((?:^|[ \t])(?:-u|--(?:proxy-)?user)(?:[ \t]+|=)["']?[^\s:"'\/]{1,64}:)(?!\[REDACTED\])[^\s"'\/]{4,}(?=[^\r\n]{0,400}?https?:\/\/)/gm;
const NETRC = /(\b(?:machine|login|account)[ \t]+[^\s]{1,200}\s{1,40}password[ \t]+)(?!\[REDACTED\])\S{4,}/g;
const SECURE_STRING = /(\bConvertTo-SecureString(?:[ \t]+-(?:AsPlainText|Force))*(?:[ \t]+-String)?[ \t]+(["']))(?!\[REDACTED\])(?:(?!\2)[^\r\n]){4,}/gi;
const PIPED_SECURE_STRING = /((["']))(?!\[REDACTED\])(?:(?!\2)[^\r\n]){4,}(?=\2[ \t]*\|[ \t]*ConvertTo-SecureString)/gi;
/** A variable named for a password and nothing else. A folder ("PWD=/home") is not one; nor is a word of two or three letters. */
const SHORT_NAME = /(?<![A-Za-z0-9_])((?:PW|PASS|PSW|PSWD|PWD|Pwd|pw|psw|pswd)[ \t]*=[ \t]*["']?)(?![\/~$.]|[A-Za-z]:|\[REDACTED\])[^\s"',;&}]{4,}/g;
/** A quote inside a value that was not opened with one belongs to the value: all of it goes. */
const QUOTE_IN_VALUE = /((?:password|passwd|secret|token|api[_-]?key)[ \t]*[:=][ \t]*)(?!\[REDACTED\])[^\s"',;&}\]()]{1,200}["'](?=[^\s"',;&}\])])[^\s,;&}]{3,}/gi;

/*
 * The shapes the NEXUS-09 review found still passing (F-5). Where nothing says that what follows is a password, the value
 * must look like one: six or more characters with a letter and a digit among them. A user and group ("node:node",
 * "1000:1000") or a script's name is left as it is, and so is a weaker password of the same shape.
 */
const STRONG = "(?=[^\\s\"',;\\]]{0,200}\\d)(?=[^\\s\"',;\\]]{0,200}[A-Za-z])(?!\\[REDACTED\\]|[$%\\/])[^\\s\"',;\\]]{6,}";
/** -u or --user with "name:password", with no web address to say that it is curl: in a list, attached, or on its own. */
const ANY_USER = new RegExp(`((?:^|[\\s"'\\[,])(?:-u|--(?:proxy-)?user)(?:["'][ \\t]*,[ \\t]*|[ \\t]*|=)["']?[^\\s:"'\\/]{1,64}:)${STRONG}`, "gm");
/**
 * A YAML or settings key that is only "pass", "pw" and the like: words that are also ordinary ones. What follows the value does
 * not matter (a comment, more words, a second key). A value that is a name with a dot in it ("result.passed2") is code, so a
 * password written like such a name passes.
 */
const CODE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/; // a name with a dot in it, as code has it: "result.passed2"
const SHORT_KEY = new RegExp(`^([ \\t]*(?:-[ \\t]+)?["']?(?:pass|pw|pwd|passwd|pswd)["']?[ \\t]*:[ \\t]*["']?)(${STRONG})`, "gim");
/** An environment name ending in _PW. */
const ENV_PW = /\b((?:[A-Z][A-Z0-9]*_)+PW[ \t]*=[ \t]*["']?)(?![\/~$%.]|\[REDACTED\])([^\s"',;&}]{4,})/g;
/**
 * What stands where a password could and is plainly something else: a folder or a file (a test's name among them), a
 * number with its unit, or a name of lower-case words joined by "_". A password that reads as one of these passes.
 */
const PLAINLY_OTHER = /^(?:[~.\\\/]|[A-Za-z]:[\\\/])|[\\\/].*\.[A-Za-z0-9]{1,5}$|^\d+(?:\.\d+)?(?:dBm|dB|px|pt|em|mm|cm|kg|kW|mW|mV|mA|kHz|MHz|GHz|Hz|ms|min|KB|MB|GB)$|^[a-z]+(?:_[a-z0-9]+)+$/;
const unlessPlain = (whole: string, head: string, value: string): string => (PLAINLY_OTHER.test(value) ? whole : `${head}${REDACTED}`);
const unlessCode = (whole: string, head: string, value: string): string => (PLAINLY_OTHER.test(value) || CODE_NAME.test(value) ? whole : `${head}${REDACTED}`);
/** Plain text is converted only with -AsPlainText; without it what follows is prose, or already encrypted. */
const BARE_SECURE_STRING = /(\bConvertTo-SecureString(?:[ \t]+-(?:AsPlainText|Force|String))*[ \t]+)(?!\[REDACTED\])(?![-$("'@])[^\s;|)]{4,}/gi;
const SECURE_VARIABLE = /\bConvertTo-SecureString(?:[ \t]+-[A-Za-z]{1,20}){0,4}[ \t]+\$([A-Za-z_]\w{0,40})(?![\w:])/gi;
const AS_PLAIN = /-AsPlainText/i;
/** The line a match stands on. */
function lineAt(text: string, at: number): string {
  const start = text.lastIndexOf("\n", at) + 1;
  let end = text.indexOf("\n", at);
  for (let more = 0; more < 5 && end >= 0 && /`\r?$/.test(text.slice(start, end)); more++) end = text.indexOf("\n", end + 1);
  return text.slice(start, end < 0 ? text.length : end);
}
/** Commands whose own -u has a ":" in its value that is no password: a group, a host and folder, a branch and path. */
const NOT_A_LOGIN = /(?:^|[\s"'\/])(?:docker|podman|rsync|git|ps|sort|chown)[ \t](?![^\r\n]*\blogin\b)[^\r\n]*$/;

/** A value put in a variable that is then handed to ConvertTo-SecureString. */
function secureVariables(input: string): string {
  const names = new Set<string>();
  for (const found of input.matchAll(SECURE_VARIABLE)) if (names.size < 20 && AS_PLAIN.test(lineAt(input, found.index))) names.add(found[1]!);
  let out = input;
  for (const name of names) out = out.replace(new RegExp(`(\\$${name}[ \\t]*=[ \\t]*(["']))(?!\\[REDACTED\\])[^\\r\\n"']{4,}(?=\\2)`, "gi"), `$1${REDACTED}`);
  return out;
}

function laterForms(input: string): string {
  return secureVariables(input)
    .replace(ANY_USER, (whole: string, head: string, offset: number, text: string) => (NOT_A_LOGIN.test(text.slice(Math.max(0, offset - 200), offset + 1)) ? whole : `${head}${REDACTED}`))
    .replace(SHORT_KEY, unlessCode).replace(ENV_PW, unlessPlain)
    .replace(BARE_SECURE_STRING, (whole: string, head: string, offset: number, text: string) => (AS_PLAIN.test(lineAt(text, offset)) ? `${head}${REDACTED}` : whole)).replace(YAML_USER, `$1${REDACTED}`).replace(WRAPPED_USER, `$1${REDACTED}`).replace(NETRC, `$1${REDACTED}`)
    .replace(SECURE_STRING, `$1${REDACTED}`).replace(PIPED_SECURE_STRING, `$1${REDACTED}`).replace(SHORT_NAME, `$1${REDACTED}`)
    .replace(QUOTE_IN_VALUE, `$1${REDACTED}`);
}

function cookies(input: string): string {
  let out = "";
  let done = 0;
  COOKIES.lastIndex = 0;
  for (let found = COOKIES.exec(input); found; found = COOKIES.exec(input)) {
    let end = found.index + found[0].length;
    if (!found[2]) {
      COOKIES.lastIndex = Math.max(found.index + 1, end - LONGEST_HEADER_WORD);
      continue;
    }
    // A header that begins with the last word of this list, with a list of its own, is left for the next turn.
    const word = /(?:Set-)?Cookie:?$/i.exec(input.slice(end - LONGEST_HEADER_WORD - 1, end));
    if (word) {
      NEXT_LIST.lastIndex = end - word[0].length;
      if (NEXT_LIST.exec(input)?.[2]) end -= word[0].length;
    }
    out += `${input.slice(done, found.index)}${found[1]}${REDACTED}`;
    // The list may have taken the name of what follows it, which no later rule would then know: that value goes too.
    const item = LAST_ITEM.exec(found[2]);
    if (item && end === found.index + found[0].length) {
      const naming = /[:=]$/.test(item[0]) ? NAMED_ALREADY : NAMING;
      naming.lastIndex = end;
      if (naming.test(input)) {
        const [start, stop] = bareValue(input, naming.lastIndex);
        // A word that is a name itself is left for the rule that takes what follows it.
        NAMING.lastIndex = stop;
        if (stop > start && !input.startsWith(REDACTED, start) && input[stop - 1] !== ":" && !NAMING.test(input)) {
          out += `${input.slice(end, start)}${REDACTED}`;
          end = stop;
        }
      }
    }
    done = COOKIES.lastIndex = end;
  }
  return out + input.slice(done);
}

/**
 * curl's ways of giving a password: -u, -U, --user and --proxy-user, with other flags in the same word or the value
 * attached. A match ends at the ":" behind the name; the password is read from there (see `passwords`). Which matches are
 * curl's is decided by `curlUsers`: elsewhere -u is often a user and a group, or a branch to follow.
 *
 * A name in quotes may hold blanks. The quote may be escaped, as in JSON, and may close again before the ":".
 */
const BROKEN = "[\\\\`^][ \\t]*(?:\\r+\\n?|\\n)[+-]?[ \\t]*";
const NAMED = `(?:\\$?(\\\\{0,8})(["'])([^:"'\\r\\n]{1,64})(["']?):|([^\\s:"']{1,64}):)`;
const CURL_USER = new RegExp(
  `-(?<=(?:\\s|^[+-])-)(?:[A-Za-z]{0,6}?[uU][ \\t]*(?:${BROKEN})?|-(?:proxy-)?user(?:[ \\t]*${BROKEN}|[ \\t]+|=))${NAMED}`,
  "gm",
);
/** What matters in a line of a command: escaped signs, quotes, the ends of a command, and curl by name or in a variable. */
const COMMAND_PART = /[\\`^]["'\\`^;|&]|["']|[;|&]+|[$%][{(]?(?:env:)?\w{0,40}?curl|(?<![A-Za-z])curl(?![A-Za-z])/gi;
/** Commands whose own -u often has a ":" in its value, and that are run in one line with curl. */
const OTHER_COMMAND = /[ \t]*(?:sudo[ \t]+)?(?:docker|podman|sort|chown)(?![\w.-])/iy;
/** A YAML line after which a block of text follows: "key: >", "- |" and the like. */
const BLOCK_HEADER = /(?::|^[+ ]?[ \t]*-|^-)[ \t]+[|>][1-9+-]{0,2}[ \t]*(?:#[^]*)?$/;
/** A first line of a diff's hunk that reads as the middle of a command: it goes on, or it begins with an option. */
const MID_COMMAND = /^[+ -]?[ \t]*-|[\\`^][ \t]*$/;

const NO_NEWLINE = /^\\ No newline at end of file\s*$/;

/** Whose an option at some place is: not curl's; after curl, but in the part of another command; curl's. */
const NOT_CURL = 0;
const OTHERS = 1;
const CURLS = 2;

/** The blanks a line begins with, a diff's "+" or "-" counted as one of them. */
const margin = (line: string): number => /^[+-]?[ \t]*/.exec(line)![0].length;

/** One reading of a text's commands, line by line. A diff has two: the text before and the text after. */
class Commands {
  #curl = false;
  #other = false;
  #quote = "";
  #continued = false;
  /** The margin of the line that opened a YAML block, or -1 outside one. A block is read as one command. */
  #block = -1;
  /** The line before was the head of a diff's hunk, which may begin anywhere in a command. */
  #hunk = false;
  /** From which place on which of the three holds, as place * 4 + which: one number for each change, however many. */
  #marks: number[] = [];
  #at = 0;

  #mark(place: number, holds: number = !this.#curl ? NOT_CURL : this.#other ? OTHERS : CURLS): void {
    if (holds !== (this.#marks.at(-1) ?? NOT_CURL) % 4) this.#marks.push(place * 4 + holds);
  }

  #end(): void {
    this.#curl = this.#other = false;
    this.#quote = "";
  }

  #another(line: string, from: number): boolean {
    OTHER_COMMAND.lastIndex = from;
    return OTHER_COMMAND.test(line);
  }

  /** A line that is not part of this reading. */
  skip(start: number): void {
    this.#mark(start, NOT_CURL);
  }

  read(line: string, start: number): void {
    const head = line.startsWith("@@");
    const indent = margin(line);
    if (head || (this.#block >= 0 && indent < line.length && indent <= this.#block)) {
      this.#block = -1;
      this.#end();
    }
    if (this.#hunk && MID_COMMAND.test(line) && !this.#another(line, indent)) this.#curl = true;
    this.#hunk = false;
    if (this.#block >= 0 && !this.#continued) this.#other = this.#another(line, indent); // a line of a block may be a command
    this.#mark(start);
    COMMAND_PART.lastIndex = 0;
    for (let found = COMMAND_PART.exec(line); found; found = COMMAND_PART.exec(line)) {
      const part = found[0];
      if (part === '"' || part === "'") {
        if (this.#quote === part) this.#quote = "";
        else if (this.#quote === "" && opensQuote(line, found.index)) this.#quote = part;
      } else if (/^[;|&]/.test(part)) {
        if (this.#quote !== "" || !this.#curl) continue;
        this.#other = this.#another(line, COMMAND_PART.lastIndex);
        this.#mark(start + found.index);
      } else if (/curl$/i.test(part)) {
        this.#curl = true;
        this.#other = false;
        this.#mark(start + found.index);
      } else if (this.#quote === "'" && part[1] === "'") {
        this.#quote = ""; // inside single quotes nothing is escaped
      }
    }
    this.#continued = /[\\`^][ \t]*$/.test(line);
    if (this.#block < 0 && BLOCK_HEADER.test(line)) {
      // A block that is an item of a list is measured from its "-".
      this.#block = /^[+ ]?[ \t]*(?=-[ \t]+[|>])/.exec(line)?.[0].length ?? indent;
    }
    this.#hunk = head;
    // The command goes on in a block, after "\", "`" or "^", and inside a quoted argument of curl.
    if (this.#block >= 0 || this.#continued || (this.#curl && this.#quote !== "")) return;
    this.#end();
  }

  /** What holds at a place; places are asked about in the order of the text. */
  at(place: number): number {
    while (this.#at < this.#marks.length && this.#marks[this.#at]! < (place + 1) * 4) this.#at++;
    return (this.#marks[this.#at - 1] ?? NOT_CURL) % 4;
  }
}

/** An apostrophe inside a word opens nothing; a quote attached to an option, as in -d'...', does. */
function opensQuote(line: string, at: number): boolean {
  return !/[A-Za-z0-9]/.test(line.charAt(at - 1)) || /(?:^|\s)-[A-Za-z]{1,6}$/.test(line.slice(Math.max(0, at - 8), at));
}

/**
 * A value that is plainly not a password, though it stands where one could: a group of the user's own name or number, or a
 * sort key of at most five characters. No password of its own can be either, so that keeping it gives nothing away. A
 * value with a blank is never one of them: more could stand behind the blank.
 */
function anothersUser(name: string, value: string): boolean {
  if (/\s/.test(value)) return false;
  return name === value.replace(/[;&|)]{1,4}$/, "") || (/^-k\d{1,3}$/.test(name) && /^\d{1,2}(?:\.\d)?[bnr]?$/.test(value));
}

/**
 * Where a password that is inside quotes ends: at the quote that closes them, or at the end of the line when none does. A
 * quote escaped `slashes` times, as in JSON, is closed by one escaped as often, or by a bare one that ends the string.
 */
function quoteEnd(text: string, from: number, quote: string, slashes: number, escapes: boolean): number {
  let i = from;
  while (i < text.length && text[i] !== "\r" && text[i] !== "\n") {
    if (slashes > 0 && text[i] === "\\") {
      let j = i;
      while (text[j] === "\\") j++;
      if (text[j] === quote && j - i === slashes) return i;
      i = text[j] === quote ? j + 1 : j;
    } else if (text[i] === quote) {
      if (slashes > 0) return i;
      // '...'\''...' and "...""..." go on: the quote is part of the password.
      if (quote === "'" && text.startsWith("\\''", i + 1)) i += 4;
      else if (text[i + 1] === quote && i + 2 < text.length && !/\s/.test(text[i + 2]!)) i += 2;
      else return i;
    } else if (escapes && (text[i] === "\\" || text[i] === "`")) {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
    } else i++;
  }
  return Math.min(i, text.length);
}

const OPENING_QUOTE = /(\$?)(\\{0,8})(["'])/y;
const BARE = /[^\s"']*/y;

/** Where the password that follows a ":" stands, when the name was not inside quotes that are still open. */
function bareValue(text: string, from: number): [number, number] {
  OPENING_QUOTE.lastIndex = from;
  const opened = OPENING_QUOTE.exec(text);
  if (opened) {
    const [found, dollar, slashes, quote] = opened as unknown as [string, string, string, string];
    return [from + found.length, quoteEnd(text, from + found.length, quote, slashes.length, quote === '"' || dollar !== "")];
  }
  let end = from;
  for (;;) {
    BARE.lastIndex = end;
    BARE.exec(text);
    end = BARE.lastIndex;
    // An escaped blank is part of the password; an option behind it is not, and is read for itself.
    if (text[end - 1] !== "\\" || (text[end] !== " " && text[end] !== "\t") || text[end + 1] === "-") return [from, end];
    end++;
  }
}

/** What a match of a rule says about the password behind it. */
interface Given {
  name: string;
  /** The quote the name and the password are inside; empty when they are not. */
  quote: string;
  slashes: number;
}

/**
 * Removes the password behind each match. `read` says what a match is, or null when it is to be passed over, before the
 * password is looked for; `keep` whether what was found is no password after all. The search goes on behind a password
 * that was looked for, so that nothing is read twice.
 */
function passwords(input: string, rule: RegExp, read: (found: RegExpExecArray) => Given | null, keep: (name: string, value: string) => boolean): string {
  let out = "";
  let done = 0;
  rule.lastIndex = 0;
  for (let found = rule.exec(input); found; found = rule.exec(input)) {
    const from = rule.lastIndex;
    const given = read(found);
    const [start, end] = !given ? [from, from]
      : given.quote === "" ? bareValue(input, from)
        : [from, quoteEnd(input, from, given.quote, given.slashes, given.quote === '"' || found[0].includes("$"))];
    if (!given || end <= start) {
      // Nothing read: another match may begin inside this one, in a name in quotes.
      rule.lastIndex = found.index + 1;
      continue;
    }
    rule.lastIndex = end;
    const value = input.slice(start, end);
    if (value.replace(/[;&|),.\\]{1,4}$/, "") === REDACTED || keep(given.name, value)) continue; // gone already, or none
    out += `${input.slice(done, start)}${REDACTED}`;
    done = end;
  }
  return out + input.slice(done);
}

/**
 * Removes the passwords given to curl. An option is curl's when curl stands before it in the same command, however far and
 * over however many lines, or in the same YAML block, or in a diff's hunk that begins in the middle of a command. A "+" or
 * "-" line of a diff belongs to one side only, so that a line taken out does not end the command that the added lines
 * continue. A plain line that begins with "-" is an option on a continued line.
 */
function curlUsers(input: string): string {
  if (!/curl/i.test(input) && !/^@@/m.test(input)) return input;
  const before = new Commands();
  const after = new Commands();
  // A run of CRs and its LF are one end: CR CR LF is how a line end converted twice looks. The run is taken whole; a
  // pattern that wants an LF behind it would read it again from every CR.
  const lineEnd = /\r+\n?|\n/g;
  for (let start = 0; start <= input.length;) {
    const end = lineEnd.exec(input);
    const line = input.slice(start, end ? end.index : input.length);
    if (!NO_NEWLINE.test(line)) { // a diff's own remark, which ends nothing
      if (line.startsWith("+")) before.skip(start); else before.read(line, start);
      if (line.startsWith("-")) after.skip(start); else after.read(line, start);
    }
    start = end ? lineEnd.lastIndex : input.length + 1;
  }
  let whose = NOT_CURL;
  return passwords(input, CURL_USER, (found) => {
    whose = Math.max(before.at(found.index), after.at(found.index));
    if (whose === NOT_CURL) return null;
    const [, slashes = "", quote = "", quoted, closed, bare] = found;
    return { name: quoted ?? bare!, quote: closed ? "" : quote, slashes: slashes.length };
  }, (name, value) => whose === OTHERS && anothersUser(name, value));
}

/** Blanks between the items of a list, over lines too: a diff's marks, a YAML "-" and an escaped line end among them. */
const BETWEEN = "[\\s+\\-]*(?:\\\\[rnt][\\s+\\-]*){0,4}";
/** An option in quotes with its value beside it: ["-u", "name:password"], "--user=name:password" or "-uname:password". */
const LISTED_USER = new RegExp(
  `(["'])(?:-[A-Za-z]{0,6}?[uU]|--(?:proxy-)?user)(?:=|\\\\{0,8}\\1${BETWEEN}(?:,${BETWEEN})?\\$?(\\\\{0,8})(["']))?([^:"'\\r\\n]{1,64}):`,
  "g",
);

/** The same for a list of arguments, which no command line shows: in a text that speaks of curl anywhere. */
function listedUsers(input: string): string {
  if (!/curl/i.test(input)) return input;
  return passwords(input, LISTED_USER, (found) => {
    const [whole, outer, slashes, quote, name] = found;
    if (quote !== undefined) return { name: name!, quote, slashes: slashes!.length };
    // Attached to its option, as one item: "-update: now" is not that.
    if (/\s/.test(input.charAt(found.index + whole.length))) return null;
    let escaped = 0;
    while (escaped < 8 && input[found.index - 1 - escaped] === "\\") escaped++;
    return { name: name!, quote: outer!, slashes: escaped };
  }, anothersUser);
}

/** A "user" setting of a curl configuration, as -K and .curlrc have it, written with "=" and quotes: anywhere. */
const CONFIG_USER = /(?<![\w.$-])(?:proxy-)?user[ \t]*=[ \t]*(\\{0,8})(["'])([^:"'\r\n]{1,64}):/g;
/** The other ways of writing it, and -u on a line of its own: only at the start of a line, in a text that speaks of curl. */
const CONFIG_LINE = /^[ \t+-]*(?:(?:proxy-)?user(?:[ \t]*[:=][ \t]*|[ \t]+)(?:(\\{0,8})(["']))?|-[uU](?:[ \t]*=[ \t]*|[ \t]*(?=["']))(?:(\\{0,8})(["']))?)([^:"'\r\n]{1,64}):/gm;

function configUsers(input: string): string {
  const quoted = passwords(input, CONFIG_USER, (found) => ({ name: found[3]!, quote: found[2]!, slashes: found[1]!.length }), anothersUser);
  if (!/curl/i.test(quoted)) return quoted;
  return passwords(quoted, CONFIG_LINE, (found) => {
    const slashes = found[1] ?? found[3] ?? "";
    const quote = found[2] ?? found[4] ?? "";
    const name = found[5]!;
    // Without quotes a name has no blank: "user of the day: ..." is a sentence.
    return quote === "" && /\s/.test(name) ? null : { name, quote, slashes: slashes.length };
  }, anothersUser);
}

const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;
/** The access key in a NEXUS address. */
const KEY_FRAGMENT = /(#key=)[A-Za-z0-9_-]{8,}/g;
/** A user name and password inside an address; the name may be empty. */
const URL_LOGIN = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@"'\\]*:[^\s/@"'\\]+@/gi;
/** A token given as the user name: long, with a digit in it. A short name alone is kept. */
const URL_TOKEN = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)(?=[^\s/:@"'\\?#]*\d)[^\s/:@"'\\?#]{16,}@/gi;

/**
 * JSON Web Tokens: a part starting "eyJ" followed by two more. Runs of token characters and dots are taken whole and then
 * looked through once, because a pattern that starts at every "eyJ" takes quadratic time on output made to do that. What
 * is kept goes into a list of its own: taking parts out of the middle of the old one would be quadratic as well.
 */
function webTokens(input: string): string {
  return input.replace(/[A-Za-z0-9_.-]{20,}/g, (run) => {
    const parts = run.split(".");
    const kept: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const at = i + 2 < parts.length ? part.search(/(?<![A-Za-z0-9_])eyJ/) : -1;
      if (at < 0 || part.length - at < 9 || parts[i + 1]!.length < 6 || parts[i + 2]!.length < 6) { kept.push(part); continue; }
      kept.push(`${part.slice(0, at)}${REDACTED}`);
      i += 2; // the two parts that belong to it
    }
    return kept.join(".");
  });
}

/**
 * V8's pattern matcher keeps a stack for some rules, and for one value of some megabytes it gives up with a RangeError.
 * What could not be checked through does not leave: the whole of it is left out, and nothing is thrown.
 */
function checked(clean: () => string): string {
  try {
    return clean();
  } catch (e) {
    if (e instanceof RangeError) return TOO_LONG;
    throw e;
  }
}

export class Redactor {
  #values = new Set<string>();

  /** An exact value that must never appear, such as a session token or a stored credential. */
  register(value: string): void {
    if (value.length >= 6) this.#values.add(value);
  }

  /** The text without its secrets; TOO_LONG alone when it holds a value too long to check. */
  text(input: string): string {
    return checked(() => this.#clean(input));
  }

  #clean(input: string): string {
    let out = input;
    for (const value of [...this.#values].sort((a, b) => b.length - a.length)) out = out.split(value).join(REDACTED);
    for (const shape of SHAPES) out = out.replace(shape, REDACTED);
    out = webTokens(out);
    out = out.replace(URL_LOGIN, `$1${REDACTED}@`).replace(URL_TOKEN, `$1${REDACTED}@`);
    out = out.replace(HEADER_LINE, `$1${REDACTED}`).replace(HEADER_ARGUMENT, `$1${REDACTED}`);
    out = laterForms(configUsers(listedUsers(curlUsers(cookies(out)))));
    out = out.replace(SCHEMED, `$1${REDACTED}`).replace(SIGNATURE, `$1${REDACTED}`);
    return out.replace(BEARER, `$1${REDACTED}`).replace(ESCAPED, `$1${REDACTED}`).replace(QUOTED, `$1$2${REDACTED}`).replace(ENV_QUOTED, `$1$2${REDACTED}`).replace(ENV_PASSWORD, `$1${REDACTED}`).replace(ASSIGNED, `$1${REDACTED}`).replace(KEY_FRAGMENT, `$1${REDACTED}`);
  }
}

export const redact = (input: string): string => new Redactor().text(input);

export const TOO_LONG = "[TOO LONG]";

/**
 * A string that someone else chose the length of, made no longer than `max` before it is cleaned. It is cut after a blank,
 * so that no half of a secret is left at the end for the rules to miss; with no blank to cut after, nothing of it is kept.
 */
export function bounded(input: string, max: number): string {
  if (input.length <= max) return input;
  let end = max;
  while (end > 0 && !/\s/.test(input[end - 1]!)) end--;
  return `${input.slice(0, end)}${TOO_LONG}`;
}

// Host paths. They are not secrets, but they name the machine's user and folders, so nothing that leaves NEXUS carries one.

/** A folder whose absolute path is replaced by a label, keeping what lies inside it. */
export interface KnownRoot { path: string; label: string }

export const PATH_REMOVED = "[PATH]";

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Either separator, however many times it was escaped on the way. */
const SEP = "[\\\\/]+";
const NAME = "[^\\\\/:*?\"<>|\\r\\n\\t]";
/** Folder names may hold spaces; the last part of a path is taken only up to the first space. */
const TAIL = `(?:${NAME}+${SEP})*[^\\\\/:*?"<>|\\s]*`;
/**
 * The name after Users or home may hold spaces even when nothing follows it: taken to the next separator or quote. The
 * match starts at the literal folder name and looks behind it, so that a long run of separators costs nothing.
 */
const USER_FOLDER = /((?<=(?:(?<![\w.~%-])(?:[\\/]mnt[\\/][a-z]|[\\/][a-z])?|(?<![A-Za-z])[A-Za-z]:)[\\/]{1,4})(?:Users|home)[\\/]{1,4})[^\\/"<>|\r\n\t]+/gi;
const FILE_URL = /\bfile:\/\/\/?(?=[^\s"'<>)/])[^\s"'<>)]+/gi;
const DRIVE_PATH = new RegExp(`(?:\\\\{2,4}\\?\\\\{1,2})?(?<![A-Za-z])[A-Za-z]:${SEP}${TAIL}`, "g");
const NETWORK_PATH = new RegExp(`(?<![\\\\\\w])\\\\{2,4}[\\w.$-]+\\\\{1,2}${TAIL}`, "g");
const UNIX_PATH = /(?<![\w.~/\\<>\]-])\/(?:[a-z]|home|Users|root|tmp|var|etc|opt|mnt|usr|srv|private|Volumes)\/[^\s"'<>)]*/g;
/** Top folders that are also common web routes. */
const DATA_PATH = /(?<![\w.~/\\<>\]-])\/(?:data|media|run|workspaces?)\/[^\s"'<>)\/]+(?:\/[^\s"'<>)]*)?/g;
const ONE_LEVEL = /^\/[^/]+\/[^/]+\/?$/;
/** Written as a web route: after an HTTP method, or as the address of a link. */
const AS_ROUTE = /(?:\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) +|\b(?:src|href|action)=|\burl\()["']?$/;
/** A share named by a file-sharing address. */
const SHARE_URL = /\b(?:smb|cifs|nfs|afp):\/\/[^\s"'<>)]+/gi;
/** A network share written with forward slashes. Not the two after a scheme or a host name. */
const SHARE_PATH = /(?<![:\w/\\.])\/\/(?=[\w.$-]+\/)[^\s"'<>)]+/g;
/** Written as a link of a page, a style sheet or a module: there two slashes usually begin a web address. */
const AS_LINK = /(?:\b(?:src|href|action)=["']?|\burl\(["']?|\b(?:from|import) *\(? *["'`])$/;
const WEB_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
/** Endings that name a machine of a local network, not one of the web. */
const LOCAL_NAME = /\.(?:local|lan|internal|intranet|corp|home|localdomain|private|arpa)$/i;
/** What a share's path can hold and a web address seldom does: an administrative share, a Windows profile folder. */
const SHARE_SIGN = /\/[^/]*\$(?:\/|$)|\/Users\//;
/** A drive path as an address carries it. */
const ENCODED_PATH = /(?:(?<![A-Za-z])|(?<=%[0-9A-Fa-f]{2}))[A-Za-z]%3A(?:%5C|%2F|[\\/])[^\s"'<>&]*/gi;

/** A web link and not a share: written as a link, to a public-looking name, with nothing in it that only a share has. */
function webLink(found: string, written: string): boolean {
  if (!AS_LINK.test(written)) return false;
  const host = found.slice(2, found.indexOf("/", 2));
  return host.length <= 253 && WEB_NAME.test(host) && !LOCAL_NAME.test(host) && !SHARE_SIGN.test(found);
}

/** The little before a match that shows how it was written. Bounded, so that many matches cost no more than their number. */
const before = (text: string, offset: number): string => text.slice(Math.max(0, offset - 24), offset);

/**
 * Replaces absolute paths. Known roots become their label; other absolute paths in the forms below go entirely. It errs
 * towards removing too much: words that follow a path and are followed by a separator are taken with it. What it cannot
 * tell apart is kept: a Unix path under a top folder not listed here; one level below /data, /media, /run or /workspace
 * written as a web route; a share on a public-looking name, written as a link, with no "$" or "Users" part.
 */
export function scrubPaths(input: string, roots: readonly KnownRoot[] = []): string {
  return checked(() => withoutPaths(input, roots));
}

function withoutPaths(input: string, roots: readonly KnownRoot[]): string {
  let out = input;
  for (const { path, label } of [...roots].sort((a, b) => b.path.length - a.path.length)) {
    const parts = path.split(/[\\/]+/).filter((p) => p !== "");
    if (parts.length < 2) continue;
    const lead = /^[\\/]/.test(path) ? "[\\\\/]{1,4}" : "";
    out = out.replace(new RegExp(`(?:file:///?)?${lead}${parts.map(escape).join(SEP)}(?![\\w-]|\\.\\w)`, "gi"), () => label);
  }
  return out.replace(FILE_URL, PATH_REMOVED).replace(SHARE_URL, PATH_REMOVED).replace(USER_FOLDER, "$1_").replace(DRIVE_PATH, PATH_REMOVED)
    .replace(ENCODED_PATH, PATH_REMOVED).replace(NETWORK_PATH, PATH_REMOVED)
    .replace(SHARE_PATH, (found: string, offset: number, text: string) => (webLink(found, before(text, offset)) ? found : PATH_REMOVED))
    .replace(UNIX_PATH, PATH_REMOVED)
    .replace(DATA_PATH, (found: string, offset: number, text: string) => (ONE_LEVEL.test(found) && AS_ROUTE.test(before(text, offset)) ? found : PATH_REMOVED));
}

/** Replaces user names where they stand as words of their own. */
export function scrubNames(input: string, names: readonly string[]): string {
  let out = input;
  for (const name of [...names].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(`(?<![\\w])${escape(name)}(?![\\w])`, "gi"), "[USER]");
  return out;
}
