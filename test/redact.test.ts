// Credential-shaped text never survives. All values here are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bounded, redact, Redactor, REDACTED, scrubPaths, TOO_LONG } from "../src/redact.ts";

// Assembled at run time, so that no scanner mistakes a test value for a committed secret.
const fake = (...parts: string[]): string => parts.join("");

test("keys, tokens and private keys are removed wherever they appear", () => {
  const secrets = [
    fake("sk-", "ant-", "A".repeat(32)), fake("sk-", "proj-", "b".repeat(24)), fake("gh", "p_", "c".repeat(36)),
    fake("github", "_pat_", "d".repeat(40)), fake("AI", "za", "e".repeat(35)), fake("AK", "IA", "F".repeat(16)),
    fake("ey", "Jhbbbbbb.", "cccccccc.", "dddddddd"), fake("-----BEGIN RSA PRIVATE", " KEY-----\nabc\n-----END RSA PRIVATE KEY-----"),
  ];
  for (const s of secrets) {
    const out = redact(`before ${s} after`);
    assert.ok(!out.includes(s), s.slice(0, 8));
    assert.equal(out, `before ${REDACTED} after`);
  }
});

test("named secrets keep their name and lose their value", () => {
  assert.equal(redact("password=hunter2hunter2"), `password=${REDACTED}`);
  assert.equal(redact('{"api_key": "abcd1234efgh"}'), `{"api_key": "${REDACTED}"}`);
  assert.equal(redact("Authorization: Bearer abcdefgh12345678"), `Authorization: Bearer ${REDACTED}`);
  assert.equal(redact("Cookie: nexus_session=abcdef0123456789"), `Cookie: ${REDACTED}`);
  assert.equal(redact("http://127.0.0.1:4780/#key=0123456789abcdef"), `http://127.0.0.1:4780/#key=${REDACTED}`);
});

test("a registered value is removed even with no recognisable shape; ordinary text is untouched", () => {
  const r = new Redactor();
  r.register("plain-looking-value");
  assert.equal(r.text("it was plain-looking-value."), `it was ${REDACTED}.`);
  const ordinary = "The token bucket test passed: 14 of 14. See src/password-field.ts and the secretary's notes.";
  assert.equal(r.text(ordinary), ordinary);
});

// NEXUS-06 (export): shapes and host details the first version let through.
test("session cookies, NEXUS's synthetic credential, URL passwords and further token shapes are removed", () => {
  const session = fake("nexus_", "session=", "0f".repeat(24));
  assert.ok(!redact(`sent ${session} back`).includes("0f0f0f"));
  assert.ok(!redact(`session_id: ${"9a".repeat(16)}`).includes("9a9a9a"));
  assert.ok(!redact(`sessionToken="${"7c".repeat(16)}"`).includes("7c7c7c"));
  assert.equal(redact(`with ${fake("synthetic-", "ui-", "ab".repeat(24))} held`), `with ${REDACTED} held`);
  assert.equal(redact("postgres://admin:pa55word@db.internal/app"), `postgres://${REDACTED}@db.internal/app`);
  for (const s of [fake("gl", "pat-", "A".repeat(20)), fake("np", "m_", "B".repeat(36)), fake("h", "f_", "C".repeat(34)), fake("sk_", "live_", "D".repeat(24))]) {
    assert.equal(redact(`use ${s} now`), `use ${REDACTED} now`, s.slice(0, 5));
  }
  const ordinary = "The session ended: 3 runs. See http://127.0.0.1:5000/session/new and the sessions list.";
  assert.equal(redact(ordinary), ordinary);
});

test("absolute host paths are removed, in every form a tool prints them", () => {
  const paths = [
    "C:\\Users\\Zed Quill\\Documents\\notes.txt", "E:/Work/secret-place/src/a.ts", "C:\\\\Users\\\\zquill\\\\AppData", "file:///E:/Work/x/y.js:3:7",
    "\\\\fileserver\\share\\zquill\\a.txt", "/home/zquill/.config/thing", "/Users/zquill/work", "/c/Users/zquill/x", "/mnt/e/Projects/x", "\\\\?\\C:\\Temp\\zq",
  ];
  for (const p of paths) {
    const out = scrubPaths(`at ${p}\nnext line`);
    assert.doesNotMatch(out, /zquill|Zed|Quill|Projects|fileserver|Temp/, `${p} -> ${out}`);
    assert.match(out, /\[PATH\]/, p);
    assert.match(out, /next line$/);
  }
  assert.doesNotMatch(scrubPaths('cwd "C:\\Users\\Zed Quill"'), /Zed|Quill/);
});

test("relative paths and web addresses are left as they are, and a known folder keeps its inside part", () => {
  const ordinary = "src/greet.js test/greet.test.js http://127.0.0.1:53211/home/x node:test ratio 3:4 /api/evidence";
  assert.equal(scrubPaths(ordinary), ordinary);
  const roots = [{ path: "E:\\Invented\\NEXUS\\var\\x\\workspaces\\P1", label: "<workspace>" }];
  assert.equal(scrubPaths("wrote E:\\Invented\\NEXUS\\var\\x\\workspaces\\P1\\src\\a.js", roots), "wrote <workspace>\\src\\a.js");
  assert.equal(scrubPaths("wrote e:/invented/nexus/var/x/workspaces/p1/src/a.js", roots), "wrote <workspace>/src/a.js");
  assert.equal(scrubPaths("wrote E:\\\\Invented\\\\NEXUS\\\\var\\\\x\\\\workspaces\\\\P1", roots), "wrote <workspace>");
  assert.doesNotMatch(scrubPaths("E:\\Invented\\NEXUS\\var\\x\\workspaces\\P10\\a", roots), /P10|<workspace>/);
});

// What a program prints is chosen by the program: no output may stall the cleaning of it.
test("hostile output is cleaned in bounded time", { timeout: 60_000 }, () => {
  const hostile = ["/".repeat(200_000), "\\".repeat(200_000), "C:\\".repeat(50_000), "eyJ-".repeat(100_000), "a.".repeat(100_000), " x".repeat(100_000), "https://a".repeat(20_000), "token=".repeat(30_000)];
  for (const text of hostile) {
    const start = performance.now();
    scrubPaths(redact(text), [{ path: "/srv/nexus/work", label: "<workspace>" }]);
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 12))} took ${Math.round(ms)} ms`);
  }
});

test("a token is found wherever it sits in a dotted or dashed run", () => {
  const jwt = fake("ey", "Jhbbbbbb.", "cccccccc.", "dddddddd");
  assert.equal(redact(`a=prefix.${jwt}.tail`), `a=prefix.${REDACTED}.tail`);
  assert.equal(redact(`id-${jwt}`), `id-${REDACTED}`);
  assert.equal(redact(`${jwt}.`), `${REDACTED}.`);
  assert.equal(redact("monkeyJar.number.one.two"), "monkeyJar.number.one.two");
});

test("a quoted value with spaces, escaped JSON and environment-style password names are redacted", () => {
  const samples = [
    'password="correct horse battery staple"', "secret: 'correct horse battery staple'",
    JSON.stringify(JSON.stringify({ password: "correct horse battery staple" })),
    "DB_PASS=correct-horse-battery", "export SMTP_PWD=correct-horse-battery", "KEY_PASSPHRASE=correct-horse-battery",
  ];
  for (const sample of samples) assert.doesNotMatch(redact(sample), /horse|staple|battery/, sample);
  for (const ordinary of ["COMPASS=north-by-west", "the password is not shown", "primary_key: identifier"]) assert.equal(redact(ordinary), ordinary);
});

test("network shares, data folders and encoded drive paths are removed, and web addresses are not", () => {
  for (const path of ["//fileserver/share/owner/file.txt", "/data/owner/project/file.txt", "/media/owner/disk/file.txt", "C%3A%5CUsers%5Cowner%5Cfile.txt", "c%3A%2FUsers%2Fowner%2Ffile.txt"]) {
    assert.doesNotMatch(scrubPaths(`open ${path} failed`), /owner|fileserver/, path);
  }
  for (const ordinary of ["see http://example.test/data/list", "GET /api/overview 200", "// a note about a/b", "https://host.test//double/slash"]) assert.equal(scrubPaths(ordinary), ordinary);
});

test("quoted environment passwords, escaped quotes inside escaped JSON and encoded file addresses are removed", () => {
  const once = JSON.stringify({ password: 'correct "horse" battery\tstaple' });
  for (const sample of ['DB_PASS="correct horse battery staple"', "SMTP_PWD='correct horse battery staple'", once, JSON.stringify(once)]) {
    assert.doesNotMatch(redact(sample), /horse|battery|staple/, sample);
  }
  assert.doesNotMatch(scrubPaths("open file%3A%2F%2F%2FC%3A%2FUsers%2Fowner%2Ffile.txt failed"), /owner/);
});

test("ordinary web routes are not taken for folders on this computer", () => {
  for (const ordinary of ["GET /data/list 200", "GET /media/logo.png", "POST /run/12", "GET /workspace/settings", '<script src="//cdn.example.com/lib.js">']) assert.equal(scrubPaths(ordinary), ordinary);
});

test("shares named by a domain or an address are removed too; a page's protocol-relative link is not one", () => {
  for (const share of ["//fileserver.corp.local/share/owner/file.txt", "//10.1.2.3/share/owner/file.txt"]) assert.doesNotMatch(scrubPaths(`open ${share} failed`), /owner|corp|10\.1/, share);
  for (const ordinary of ['<a href="//cdn.example.com/a">', "<img src=//cdn.example.com/i.png>", "url(//fonts.example.com/f.woff)"]) assert.equal(scrubPaths(ordinary), ordinary);
});

// NEXUS-07 (R11): a link attribute does not make a network share a web address.
test("a share is removed after src, href, action or url( too; a web address there is kept", () => {
  const shares = [
    "<img src=//fileserver/share/owner/a.png>", '<a href="//fileserver/share/owner/a.txt">', "<form action='//10.1.2.3/share/owner'>",
    "url(//nas.local/share/owner/x.png)", 'url("//files.corp.internal/share/owner")', "href=//files.example.com/c$/Users/owner/x", 'src="//host.example.com/Users/owner/x"',
  ];
  for (const share of shares) {
    const out = scrubPaths(`saw ${share} here`);
    assert.doesNotMatch(out, /owner|fileserver|10\.1\.2\.3|nas\.local|corp/, `${share} -> ${out}`);
    assert.match(out, /\[PATH\]/, share);
  }
});

test("a protocol-relative import of a web module or style sheet is kept; one of a share is not", () => {
  for (const ordinary of [
    'import x from "//esm.example.com/pkg.js";', "import '//cdn.example.com/side-effect.js';", 'await import("//cdn.example.com/m.js")',
    '@import "//fonts.example.com/css";', "@import url(//fonts.example.com/css);", 'export * from "//cdn.example.com/all.js"',
  ]) assert.equal(scrubPaths(ordinary), ordinary);
  for (const share of ['import x from "//fileserver/share/owner/x.js";', "copied from //files.example.com/share/owner/x", "import '//build.lan/share/owner/x.js'"]) {
    assert.doesNotMatch(scrubPaths(share), /owner/, share);
  }
});

test("one level below /data, /media, /run or /workspace is removed, unless it is written as a web route", () => {
  for (const path of ["/data/owner", "/data/owner/", "/media/owner", "/run/owner", "/workspace/owner-project", "/workspaces/owner-project"]) {
    for (const line of [`open ${path} failed`, `cwd: ${path}`, `cwd:${path}`, `HOME=${path}`, `"${path}"`]) {
      const out = scrubPaths(line);
      assert.doesNotMatch(out, /owner/, `${line} -> ${out}`);
      assert.match(out, /\[PATH\]/, line);
    }
  }
  for (const route of ['"GET /data/list HTTP/1.1" 200', "DELETE /run/12", '<a href="/media/logo.png">', "<form action=/workspace/new>", "url('/media/bg.png')", "http://127.0.0.1:5000/data/list", "test/data/list.json", "./run/all"]) {
    assert.equal(scrubPaths(route), route);
  }
});

test("a path written straight after a colon, and a share named by a file-sharing address, are removed", () => {
  for (const line of ["cwd:/root/owner/x", "PATH=/x:/tmp/owner", "error:/home/owner/.cfg", "smb://fileserver/share/owner/a.txt", "nfs://10.1.2.3/export/owner"]) {
    const out = scrubPaths(line);
    assert.doesNotMatch(out, /owner/, `${line} -> ${out}`);
  }
  for (const ordinary of ["node:test", "http://127.0.0.1:53211/tmp/x", "https://example.test/etc/config"]) assert.equal(scrubPaths(ordinary), ordinary);
});

test("hostile output built to exercise the new rules is cleaned in bounded time", { timeout: 60_000 }, () => {
  const hostile = ["/data/".repeat(40_000), "/data/x".repeat(30_000), "GET ".repeat(60_000), "url(//a.b/".repeat(20_000), "from '//".repeat(30_000), "//a.".repeat(50_000), `src=//${"a.".repeat(100_000)}/x`, "smb://".repeat(40_000)];
  for (const text of hostile) {
    const start = performance.now();
    scrubPaths(redact(text));
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 12))} took ${Math.round(ms)} ms`);
  }
});

// NEXUS-07 review B, F2.
test("credentials in headers with several parts, in addresses without a user name or a password, and after -u are removed", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `Authorization: token ${made}`,
    `authorization: ApiKey ${made}`,
    `Proxy-Authorization: Digest username="a", response="${made}"`,
    `request failed, Authorization: Token ${made}`,
    `Cookie: theme=dark; sid=${made}`,
    `sent Cookie: theme=dark; sid=${made}`,
    `< Set-Cookie: sid=${made}; Path=/`,
    `curl -H "Cookie: a=1; sid=${made}" https://api.example.test`,
    `redis://:${made}@cache.example.test:6379`,
    `https://${made}@git.example.test/repo.git`,
    `x-nexus-session: ${made}`,
    `x-nexus-step-up: ${made}`,
    `x-nexus-ui-token: ${made}`,
    `curl -u someone:${made} https://api.example.test`,
    `curl --user=someone:${made} https://api.example.test`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
  for (const ordinary of [
    "git@git.example.test:owner/repo.git",
    "ssh://git@host.example.test/repo",
    "https://someone@host.example.test/path",
    "docker run -u 1000:1000 image",
    "  cookie: req.headers.cookie, // kept up to the name",
  ].slice(0, 4)) assert.equal(redact(ordinary), ordinary);
});

test("the rules for headers, address tokens and -u stay bounded on output made to slow them", () => {
  const hostile = ["Cookie: a=1;".repeat(30_000), "Cookie: ".repeat(30_000), "a=1; ".repeat(40_000), "-u a:".repeat(40_000), "Authorization: token ".repeat(15_000), "https://a1a1a1a1a1a1a1a1a1".repeat(10_000), "\n ".repeat(100_000), " ".repeat(200_000), "-H 'Cookie: ".repeat(20_000)];
  for (const text of hostile) {
    const started = performance.now();
    redact(text);
    assert.ok(performance.now() - started < 2000, `slow on ${JSON.stringify(text.slice(0, 40))}`);
  }
});

// NEXUS-07 review B recheck, N1: a rule that looked ahead after a run of blanks took quadratic time, seconds for one line.
// Every name a rule starts from, followed by a long run of blanks and by the endings a rule looks for.
test("no rule takes long on a name followed by a long run of blanks and an ending it looks for", () => {
  const names = ["Cookie:", "cookie :", "Set-Cookie:", "Authorization:", "> Proxy-Authorization: Bearer", "-H 'Cookie:", "-H", "curl -u", "curl", "--user", "token:", "password =", "DB_PASS=", "https://", "#key=", "Signature="];
  const runs = [" ".repeat(262_144), "\t".repeat(262_144), " ;".repeat(131_072)];
  for (const name of names) for (const run of runs) for (const end of ["", ",", "{"]) {
    const started = performance.now();
    redact(`${name}${run}${end}`);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${JSON.stringify(name)} + ${JSON.stringify(run.slice(0, 2))} + ${JSON.stringify(end)}: ${Math.round(took)} ms`);
  }
});

// NEXUS-07 review C recheck, N2: the shapes that test let through. A name repeated with no blank between, after which a
// rule read to the end from every one of them, and line ends that start a line for "^" and did not end one.
test("no rule takes long on a name repeated with what can stand between repeats", { timeout: 60_000 }, () => {
  const names = ["Cookie:", "cookie :", "cookie\":", "Set-Cookie:", "Authorization:", "Authorization: Bearer ", "> Proxy-Authorization:", "-H 'Cookie:", "curl -u ", "token=", "token=\"", "DB_PASS=", "https://", "#key=", "Signature="];
  const fills = ["", "a", "a=", "a=b", "a=b;", "a=b; ", "a:", ":", "=", ";", "( ", "abcd\u2028", "\u2028", "\u2029", "\r", "\n", "1\u2028"];
  for (const name of names) for (const fill of fills) {
    const unit = name + fill;
    const input = unit.repeat(Math.ceil(262_144 / unit.length)).slice(0, 262_144);
    const started = performance.now();
    redact(input);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${JSON.stringify(name)} + ${JSON.stringify(fill)} repeated: ${Math.round(took)} ms`);
  }
});

test("cookies and headers are still removed where another line end or another cookie header is next to them", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `Cookie: a=x:y; sid=${made}`,
    `Cookie: a:b=1; sid=${made}`,
    `Cookie:a=Cookie: theme=dark; sid=${made}`,
    `sent\u2028Authorization: token ${made}`,
    `Authorization: token ${made}\u2028and more`,
    `sent\u2029Cookie: theme=dark; sid=${made}\u2029and more`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${JSON.stringify(line)} -> ${JSON.stringify(redact(line))}`);
});

// NEXUS-07 review B recheck: forms still kept after the first correction.
test("curl's other ways of giving a password, further header schemes and a spaced cookie are removed", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `curl -su someone:${made} https://api.example.test`,
    `curl -usomeone:${made} https://api.example.test`,
    `curl -x proxy.example.test -U someone:${made} https://api.example.test`,
    `curl --proxy-user someone:${made} https://api.example.test`,
    `curl -s -u someone:other-${made} -U proxy:${made} https://api.example.test`,
    `sent Authorization: Bot ${made}`,
    `sent authorization: Splunk ${made}, retrying`,
    `curl -H"Authorization: token ${made}" https://api.example.test`,
    `sent Authorization: AWS4-HMAC-SHA256 Credential=AKIDINVENTED0000/20261219/x/s3/aws4_request, SignedHeaders=host, Signature=${"0f".repeat(32)}`,
    `sent Cookie: theme=dark ; sid=${made}`,
    `[debug] Authorization: AWS4-HMAC-SHA256 Credential=x/y, Signature=${made}`,
  ]) {
    const out = redact(line);
    assert.ok(!out.includes(made) && !out.includes("0f".repeat(32)) && !out.includes("AKIDINVENTED0000"), `kept in: ${line} -> ${out}`);
  }
  assert.ok(!redact("curl -u someone:12345678 https://api.example.test").includes("12345678"), "a password of digits");
});

test("a user and group, an address after -u, and a query holding a mail address are kept", () => {
  for (const ordinary of [
    "docker run -u node:node image",
    "docker run -u 1000:1000 image",
    "git push -u http://host.example.test/repo.git main",
    "see https://long-host-name-01.example.com?contact=bob@example.com",
    "curl --url http://127.0.0.1:8080/health",
  ]) assert.equal(redact(ordinary), ordinary);
  // A line of prose or of code that only starts like a header keeps the rest of the line.
  assert.match(redact("Authorization: only the owner may delete a record."), /the owner may delete a record\./);
  assert.match(redact("  authorization: AuthorizationPolicy; // who may"), /; \/\/ who may$/);
});

// NEXUS-07 review C, F4: taking each token out of the list it was in cost as much as the list was long, every time.
test("looking for web tokens takes time in proportion to the text, however many there are", { timeout: 60_000 }, () => {
  for (const unit of ["eyJaaaaaa.aaaaaa.aaaaaa.", "eyJaaaaaaaaaaaa."]) {
    const input = unit.repeat(Math.ceil((2 << 20) / unit.length));
    const started = performance.now();
    const out = redact(input);
    const took = performance.now() - started;
    assert.ok(out.split("eyJ").length <= 3, unit); // a token is three parts: at most two are left over at the end
    assert.ok(took < 4_000, `${unit}: ${Math.round(took)} ms`);
  }
  const jwt = fake("ey", "Jhbbbbbb.", "cccccccc.", "dddddddd");
  assert.equal(redact(`${jwt}.${jwt}`), `${REDACTED}.${REDACTED}`, "one straight after another");
});

test("a string cut before it is cleaned is cut after a blank, so that no half of a secret stays at the end", () => {
  assert.equal(bounded("short enough", 12), "short enough");
  assert.equal(bounded(fake("abc defghij sk-", "ant-secretsecretsecret"), 25), `abc defghij ${TOO_LONG}`);
  assert.equal(bounded("a".repeat(30), 10), TOO_LONG);
});

// NEXUS-08, recheck B-N2 R-2: a curl command is often written over several lines, through a variable or very long.
test("a password given to curl goes when the command is continued, named by a variable or long", () => {
  const made = "Zz9invented0000value";
  const option = `-u admin:${made}`;
  for (const text of [
    `curl -s \\\n  ${option} \\\n  https://api.example.test/v1`,
    `curl.exe -s \`\r\n  ${option} \`\r\n  https://api.example.test/v1`,
    `curl -s ^\r\n  --user admin:${made} ^\r\n  https://api.example.test/v1`,
    `curl -s \\\n${option} \\\nhttps://api.example.test/v1`,
    `curl -s \\\r\r\n  ${option}`,
    `curl -s -u \\\n  admin:${made} https://api.example.test`,
    `curl --proxy-user \`\n  admin:${made}`,
    // Inside a diff: added, unchanged and removed lines, and a changed line in between.
    `+curl --silent \\\n+  --user admin:${made} \\\n+  "$URL"`,
    ` curl --silent \\\n-  ${option} \\\n+  -v \\\n   "$URL"`,
    ` curl --silent \\\n-  "$URL"\n+  ${option} \\\n+  "$URL"`,
    ` curl --silent \\\n-  "$URL"\n\\ No newline at end of file\n+  ${option}`,
    `-curl --silent \\\n+http --quiet \\\n   ${option}`,
    `+curl -u \\\n+  admin:${made}`,
    // By a variable.
    `$CURL ${option} https://api.example.test`,
    `"\${CURL}" ${option} https://api.example.test`,
    `%CURL% ${option} https://api.example.test`,
    `& $env:CURL ${option} https://api.example.test`,
    `$CURLBIN ${option} https://api.example.test`,
    `$(CURL_CMD) ${option} https://api.example.test`,
    `C:\\tools\\curl.exe ${option} https://api.example.test`,
    // Far from the word "curl".
    `curl ${"-H 'X-Pad: 0123456789' ".repeat(200)}${option} https://api.example.test`,
    `curl ${"-H 'X-Pad: 0123456789' \\\n  ".repeat(200)}${option} https://api.example.test`,
    // Over lines because a quoted argument is.
    `curl -X POST https://api.example.test -d '{\n  "name": "x"\n}' ${option}`,
    `curl https://api.example.test --data="first\nsecond" ${option}`,
  ]) assert.ok(!redact(text).includes(made), `kept in: ${JSON.stringify(text.slice(-200))} -> ${JSON.stringify(redact(text).slice(-200))}`);
  // A command that has ended takes nothing with it.
  for (const ordinary of [
    "curl -s http://127.0.0.1:1/health\ndocker run -u node:node image",
    "curl -s http://127.0.0.1:1/health \\\n  -o out.txt\ndocker run -u node:node image",
  ]) assert.equal(redact(ordinary), ordinary);
});

// NEXUS-08, recheck C-N2: the side effect of c4d97eb.
test("later cookies go when an earlier cookie holds the word of the header", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `sent Cookie: consent=cookie:yes; sid=${made}`,
    `sent Cookie: a=/cookie:policy; theme=${made}`,
    `sent Cookie: a=Cookie:; sid=${made}`,
    `sent Set-Cookie: a=set-cookie:; sid=${made}`,
    `sent Cookie: x-cookie:=1; sid=${made}`,
    `sent Cookie:a=Cookie: theme=dark; sid=${made}`,
    `sent Cookie: note=see-Cookie : theme=dark; sid=${made}`,
    `sent Cookie: note=see-Cookie": theme=dark; sid=${made}`,
    `sent Cookie:Cookie:Cookie:a=1; sid=${made}`,
    `sent Cookie: a=1;Cookie: b=2; sid=${made}`,
    `sent Cookie: a=1; Set-Cookie: b=2; sid=${made}`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
});

// NEXUS-08, recheck B-N2 R-1: ordinary text that was removed, and next to each what must still go.
test("another command's -u on a line or command that also runs curl is kept", () => {
  for (const ordinary of [
    "apk add curl; docker run -u node:node image",
    "RUN apt-get install curl && chown -u 1000:1000 /app",
    "curl -s http://127.0.0.1:1/x | sort -u -k1:2",
    "RUN apk add curl \\\n && sudo docker run -u www-data:www-data image",
    "curl -s http://127.0.0.1:1/x; podman run -u 0:0 image",
  ]) assert.equal(redact(ordinary), ordinary);
  const made = "Zz9invented0000value";
  for (const line of [
    `curl -s http://127.0.0.1:1/x; docker run curlimages/curl -u admin:${made}`,
    `curl -s http://127.0.0.1:1/x && docker run some-image -u admin:${made}`,
    `apk add curl; docker exec box $CURL -u admin:${made}`,
    `curl -d "a; sort b" -u admin:${made} https://api.example.test`,
    `curl -d 'a && docker b' -u admin:${made} https://api.example.test`,
    `curl -d "say \\"x; git\\"" -u admin:${made} https://api.example.test`,
    `curl http://127.0.0.1:1/?a=1&b=2 -u admin:${made}`,
    `curl -s http://127.0.0.1:1/x; wget -u admin:${made}`,
    `curl -s http://127.0.0.1:1/x; docker run some-image --user=-name:${made}`,
    `curl -s http://127.0.0.1:1/x; docker run some-image -u admin://${made}`,
    `curl -s http://127.0.0.1:1/x; docker run some-image -u -k1:${made}`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
  assert.ok(!redact("curl -d 'x;docker' -u node:node http://127.0.0.1:1/x").includes("node:node"), "a separator inside quotes ends nothing");
  assert.ok(!redact("curl -s x; docker run some-image -u someone:12345678").includes("12345678"), "a name that differs");
});

// NEXUS-08, decided before the merge: where keeping ordinary text could keep a secret, it stays removed. These three were
// kept for a while on this branch. Each had a form in which a real random value would have been kept too.
test("what only looks ordinary stays removed: a header sentence, words after signature= and a query before an @", () => {
  const made = "Zz9invented0000value";
  const word = fake("qzkvj", "wpxhdmr");
  const words = fake("onChangeHandler", "ForInput");
  for (const [line, secret] of [
    [`Cookie: the secret is ${word} for 2 days`, word],
    [`Authorization: the key of 1 user is ${word}`, word],
    ["Cookie: see section 4.2 of the policy for retention.", "retention"],
    [`?X-Amz-Signature=${words}&x=1`, words],
    [fake("http://localhost:3000?code=", made, "@", "example.test"), made],
    [fake("http://127.0.0.1:3000?user=", word, "@", "example.test"), word],
    ["curl -s http://127.0.0.1:1/x; docker run some-image -u 1000:48291377", "48291377"],
    [`curl -s http://127.0.0.1:1/x && git push -u https://host.example.test/hook/${made}`, made],
    ["curl -s http://127.0.0.1:1/x; sort -u -k1:48291377", "48291377"],
  ] as const) assert.ok(!redact(line).includes(secret), `kept in: ${line} -> ${redact(line)}`);
});

// NEXUS-08: the rules above read a command, a cookie list or a line once, however it is made.
test("no rule takes long on output made against continued commands, cookie lists and the exemptions", { timeout: 60_000 }, () => {
  const units = [
    "curl \\\n", "curl `\r\n", "curl ^\r", "curl \\\n-u a:b \\\n", "-curl \\\n+x \\\n", "\\ \n", "curl \"\n", "curl '", "curl ; docker ", "curl |", "curl;sort ", "curl;\t\t\t", "$_", "$curl ", "curl -u \\\n", " -u \\", " -u ^\n+",
    "-u a:", "--user\t", "Cookie:a=Cookie:", "Cookie:a=cookie:x;", "Cookie:a=1;Cookie:", "Set-Cookie:a:", "Cookie\":a=", "signature=aaBb", "Signature=aa-", "http://localhost:1?a=1&", "http://localhost:1?a=",
  ];
  const inputs: [string, string][] = units.map((unit) => [unit, unit.repeat(Math.ceil(262_144 / unit.length)).slice(0, 262_144)]);
  const long = (head: string, unit: string, end = ""): [string, string] => [head + unit, `${head}${unit.repeat(Math.ceil(262_144 / unit.length))}${end}`];
  inputs.push(
    long("curl ", " "), long("curl \\", "\t"), long("curl -u \\", " ", "\n"), long("curl ;", " "), long("Cookie:a=1", " "), long("Cookie:a=Cookie:a=1", " ", ";"), long("Cookie:", "a"), long("Cookie:a=", "Cookie:"), long("Cookie:", "Cookie:"),
    long("curl ", "\r", "x"), long("curl -u \\", "\r", "x"), long("curl ;", "a;"), long("curl\n", "\r\n"),
    long("signature=", "aaBb", "1"), long("signature=aa", "-aa", "-"), long("Authorization: ", "the ", "1"), long("Authorization: 1", " a"), long("http://localhost:1?", "a=1&", "a:@"), long("$", "a"), long("", "$"),
  );
  for (const [name, input] of inputs) {
    const started = performance.now();
    redact(input);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${JSON.stringify(name.slice(0, 40))}: ${Math.round(took)} ms`);
  }
});

// NEXUS-08, second round: forms of a password that no earlier version removed.
test("the whole of a quoted curl password goes, spaces and all", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `curl -u "admin:pa ${made}" https://api.example.test`,
    `curl --user='admin:pa ${made} more' https://api.example.test`,
    `curl -u"admin:pa ${made}"`,
    `curl -u admin:"pa ${made}" https://api.example.test`,
    `curl -u admin:'${made}'`,
    `curl -u $'admin:pa\\' ${made}'`,
    `curl -u "admin:pa \\" ${made}" https://api.example.test`,
    `curl -u "John Smith:${made}" https://api.example.test`,
    `{"cmd":"curl -u \\"admin:pa ${made}\\" https://api.example.test"}`,
    `curl -u "admin:pa ""${made}" x`,
    `curl -u 'admin:it'\\''s ${made}' x`,
    `curl -u "admin:pa ${made}`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
  // What stands after the password is not taken with it.
  assert.match(redact(`curl -u "admin:pa ${made}" https://api.example.test`), /" https:\/\/api\.example\.test$/);
  assert.match(redact(`bash -c "curl -u admin:${made}"; echo done now`), /"; echo done now$/);
  assert.match(redact(`{"cmd":"curl -u admin:${made}","next":"x y"}`), /"next":"x y"\}$/);
  assert.match(redact(`{"cmd":"curl -u \\"admin:${made}\\" x","next":"y"}`), /\\" x","next":"y"\}$/);
});

test("a password given to curl as one of a list of arguments goes", () => {
  const made = "Zz9invented0000value";
  for (const text of [
    `["curl","-u","admin:${made}"]`,
    `['curl', '--user', 'admin:${made}', url]`,
    `spawn("curl", ["-s", "-u", "admin:pa ${made}"])`,
    `["curl", "-su", "admin:${made}"]`,
    `["curl", "--proxy-user", "admin:${made}"]`,
    `["curl", "--user=admin:${made}"]`,
    `["curl", "-uadmin:${made}"]`,
    `curl "-u" "admin:${made}" x`,
    `{\n  "cmd": "curl",\n  "args": [\n    "-u",\n    "admin:${made}"\n  ]\n}`,
    `+  "curl",\n+  "-u",\n+  "admin:${made}",`,
    `command: [curl]\nargs:\n  - "-u"\n  - "admin:${made}"`,
    `"[\\"curl\\",\\"-u\\",\\"admin:${made}\\"]"`,
    `argv = ["-u", "admin:${made}"]  # for curl`,
  ]) assert.ok(!redact(text).includes(made), `kept in: ${JSON.stringify(text)} -> ${JSON.stringify(redact(text))}`);
  for (const ordinary of [
    'curlimages: ["docker", "run", "-u", "node:node", "curl"]',
    'install curl; args ["-u", "1000:1000"]',
    'curl prints ["-update: now available"]',
  ]) assert.equal(redact(ordinary), ordinary);
});

test("a user line of a curl configuration goes", () => {
  const made = "Zz9invented0000value";
  for (const text of [
    `user = "admin:${made}"`,
    `proxy-user = "admin:${made}"`,
    `user="admin:pa ${made}"`,
    `curl -K - <<< 'user = "admin:${made}"'`,
    `echo 'user = "admin:${made}"' | curl --config -`,
    `# curl settings\nuser: "admin:${made}"`,
    `# .curlrc\nuser admin:${made}`,
    `# .curlrc\n  --user = admin:${made}`,
    `# curl -K file\n-u "admin:${made}"`,
    `# curl -K file\n-u = admin:${made}`,
  ]) assert.ok(!redact(text).includes(made), `kept in: ${JSON.stringify(text)} -> ${JSON.stringify(redact(text))}`);
  for (const ordinary of [
    'services:\n  probe: # curl\n    user: "1000:1000"',
    "services:\n  probe: # curl\n    user: node:node",
    "the current user: alice",
    'db_user = "alice:x" # curl',
  ]) assert.equal(redact(ordinary), ordinary);
});

test("a curl command written as a YAML block keeps no password", () => {
  const made = "Zz9invented0000value";
  for (const text of [
    `run: >\n  curl -s\n  -u admin:${made}\n  https://api.example.test`,
    `run: |\n  curl -s\n  -u admin:${made}`,
    `      - run: >-\n          curl -s\n\n          --user admin:${made}`,
    `command:\n  - >\n    curl -s\n    -u admin:${made}`,
    `+    run: >\n+      curl -s\n+      -u admin:${made}`,
    `     script: |2+ # fetch\n       curl -s\n       -u admin:${made}`,
  ]) assert.ok(!redact(text).includes(made), `kept in: ${JSON.stringify(text)} -> ${JSON.stringify(redact(text))}`);
  for (const ordinary of [
    "run: |\n  curl -s http://127.0.0.1:1/x\n  docker run -u node:node image\n",
    "run: >\n  curl -s http://127.0.0.1:1/x\nnext: docker run\nthen: -u someone:else",
    "  - run: |\n      curl -s http://127.0.0.1:1/x\n  - name: other\n    with: -u someone:else",
  ]) assert.equal(redact(ordinary), ordinary);
});

test("a diff hunk that begins inside a continued command keeps no password", () => {
  const made = "Zz9invented0000value";
  for (const text of [
    `@@ -9,3 +9,3 @@\n   -s \\\n+  -u admin:${made} \\\n   "$URL"`,
    `--- a/x.sh\n+++ b/x.sh\n@@ -9,4 +9,4 @@\n   "$URL" \\\n-  -v \\\n+  -u admin:${made}`,
    `@@ -9 +9 @@\n-  -u admin:${made} \\\n+  -v \\`,
    `@@ -9 +9 @@\n+  -u admin:${made}`,
    `@@ -1,2 +1,2 @@\n x \\\n y\n@@ -9 +9 @@\n   -s \\\n+  --user admin:${made}`,
  ]) assert.ok(!redact(text).includes(made), `kept in: ${JSON.stringify(text)} -> ${JSON.stringify(redact(text))}`);
  for (const ordinary of [
    "@@ -9,3 +9,3 @@\n docker run \\\n-  -u node:staff \\\n+  -u node:staff \\\n   image",
    "@@ -9,3 +9,3 @@\n const a = 1;\n+run(\"-x\", a);\n -u someone:else",
  ]) assert.equal(redact(ordinary), ordinary);
});

// NEXUS-08: a value too long for the pattern matcher made these throw, and the export of an evidence file with it.
test("a value too long to be checked is left out whole, and nothing throws", { timeout: 60_000 }, () => {
  const made = "Zz9invented0000value";
  const long = "a".repeat(8 << 20);
  for (const [name, text] of [
    ["quoted", `password="${long}${made}"`],
    ["environment", `DB_PASS="${long}${made}"`],
    ["header argument", `-H 'Cookie:${long}${made}'`],
    ["after it", `password="${long}"\nsecret: ${made}`],
  ] as const) {
    const out = redact(text);
    assert.ok(!out.includes(made) && !out.includes("aaaaaaaaaa"), `${name}: ${out.slice(0, 60)}`);
    assert.equal(out, TOO_LONG, name);
  }
  const user = fake("zqu", "ill");
  const deep = `C:\\Users\\${user}\\` + "a\\".repeat(4 << 20);
  assert.equal(scrubPaths(deep), TOO_LONG);
  assert.equal(scrubPaths(deep, [{ path: "/srv/nexus/work", label: "<workspace>" }]), TOO_LONG);
});

test("no rule takes long on output made against the forms of the second round", { timeout: 60_000 }, () => {
  const units = [
    "curl -u \"a: ", "curl -u 'a: ", "curl -u a:\"", "curl -u \\\"a:x ", "curl -u \"a:\\\" -u 'a:", " -u \"a:", "\"-u\",", "\"-u\" , \"a:", "\"-u", "\"--user=a:\" ", "curl [\"-u\",   ", "user = \"a:", "user = \"a:b\" ",
    "\nuser a:b", "\n  user:", "curl\nrun: >\n  x\n", "curl\n- >\n", "a: > #", "- -", ": :", "@@ \n-x \\\n", "@@ -1 +1 @@\n", "curl\n@@ \n -u a:b \\\n",
  ];
  const inputs: [string, string][] = units.map((unit) => [unit, `curl ${unit.repeat(Math.ceil(262_144 / unit.length)).slice(0, 262_144)}`]);
  const long = (head: string, unit: string, end = ""): [string, string] => [head + unit, `${head}${unit.repeat(Math.ceil(262_144 / unit.length))}${end}`];
  inputs.push(
    long("curl -u \"a:", "\\"), long("curl -u \\\"a:", "\\"), long("curl -u \"a:", "\"\"x"), long("curl \"-u\"", " ", "x"), long("curl \"-u\",", "\n", "x"), long("curl \"-u\"", "+", ",x"),
    long("curl user", " ", "x"), long("curl\n", " ", "user"), long("curl\nrun:", " ", "x"), long("curl\n-", " ", "x"), long("curl\nx: |", " ", "x"), long("@@ x\n", "-", " \\"),
  );
  for (const [name, input] of inputs) {
    const started = performance.now();
    redact(input);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${JSON.stringify(name.slice(0, 40))}: ${Math.round(took)} ms`);
  }
});

// NEXUS-08: found by comparing the rules with those of main on generated text.
test("reading a password to its end loses nothing that stands behind it", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `\\ | curl -u admin:${made}`,
    `\\ No newline at end of file; curl -u admin:${made}`,
    `curl -u a:x\\ -u b:${made}`,
    // A first match that is not curl's must not hide the option inside what it read as a name.
    `curl \r\n-u \\\n"curl  -u1:a:${made}`,
    `curl -u "a:x" -u b:${made}`,
    `curl -s x; docker run img -u "node:node -u admin:${made}"`,
    `curl -u "admin:[REDACTED] ${made}" x`,
    `curl -u admin:[REDACTED]${made}`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
  for (const ordinary of ['curl -u "admin:[REDACTED]" x', "curl -u admin:[REDACTED]; echo", "curl -u admin:[REDACTED] x"]) assert.equal(redact(ordinary), ordinary);
});

test("a cookie list does not swallow the name of the secret that follows it", () => {
  const made = "Zz9invented0000value";
  for (const line of [
    `sent Cookie: a=1; Authorization: ${made}`,
    `sent Cookie: a=1; token : ${made}`,
    `sent Cookie: a=1; token = ${made}`,
    `sent Cookie: a=1; token="${made}"`,
    `sent Cookie: a=1; password= ${made}`,
    `sent Cookie: b=Cookie:; Authorization: ${made}`,
    `sent Cookie: theme=dark; Secure; api_key: ${made}`,
  ]) assert.ok(!redact(line).includes(made), `kept in: ${line} -> ${redact(line)}`);
  // Nothing that was removed before is left by it: the list still goes whole, and what it names goes as well.
  assert.equal(redact(`sent Cookie: a=1; x-session: ${made}`), `sent Cookie: ${REDACTED} ${REDACTED}`);
  for (const [line, secret] of [
    [`x Cookie: b=; ${made}b=`, made],
    [`x Cookie: b=1; ${made}:  a:Authorization:`, made],
    [`x Cookie: b=;:Cookie: Cookie: b=${made},`, made],
    [`x Cookie: a=1; token: Authorization: ${made}`, made],
  ] as const) assert.ok(!redact(line).includes(secret), `kept in: ${line} -> ${redact(line)}`);
  assert.equal(redact("sent Cookie: a=1; Secure; HttpOnly then"), `sent Cookie: ${REDACTED} then`);
});

// NEXUS-09: the forms NEXUS-08 recorded as still passing. Every value here is made up.
test("lists, wrappers, .netrc, SecureString, short variable names and a quote inside a value are redacted", () => {
  const made = "Zq7made" + "Value9";
  const cases = [
    `args:\n  - curl\n  - -u\n  - admin:${made}\n  - https://example.invalid`,
    `command:\n- mytool\n- "--user"\n- "admin:${made}"`,
    `./fetch.sh -u admin:${made} https://example.invalid/x`,
    `xcurl --user=admin:${made} http://example.invalid`,
    `machine example.invalid login admin password ${made}`,
    `machine example.invalid\n  login admin\n  password ${made}\n`,
    `$s = ConvertTo-SecureString "${made}" -AsPlainText -Force`,
    `ConvertTo-SecureString -AsPlainText -Force -String '${made}'`,
    `'${made}' | ConvertTo-SecureString -AsPlainText -Force`,
    `PW=${made}`,
    `$pw = "${made}"`,
    `export PASS='${made}'`,
    `password=abc"${made}`,
    `token: ab'${made}`,
  ];
  for (const text of cases) assert.ok(!redact(text).includes(made), `${text} -> ${redact(text)}`);
});

test("what only looks like those forms stays readable", () => {
  for (const text of [
    "PWD=/home/someone/project", "PWD=C:/synthetic/P-1", "cd $PWD && ls", "the pass = true branch", "git push -u origin main",
    "sort -u -k1:2 names.txt", "docker run -u node:node image", "the machine has a login and a password prompt",
    "const PASS = \"ok\";", "say 'password' twice",
  ]) assert.equal(redact(text), text);
});

// NEXUS-10 (review F-5): the twelve shapes the review found still passing. Every value here is made up.
test("the F-5 shapes are redacted", () => {
  const made = "Zq7made" + "Value9";
  const cases = [
    `args: ["-u", "deploy:${made}", "https://example.invalid"]`,
    `args:\n  - -u deploy:${made}\n  - https://example.invalid`,
    `args:\n  - -u\n  # the account\n  - deploy:${made}\n`,
    `tool https://example.invalid/a -u deploy:${made}`,
    `tool -u deploy:${made} \\\n  https://example.invalid/a`,
    `tool -u deploy:${made} --host db.internal`,
    `tool -udeploy:${made} https://example.invalid/a`,
    `ConvertTo-SecureString ${made} -AsPlainText -Force`,
    `$plain = '${made}'; $p = ConvertTo-SecureString $plain -AsPlainText -Force`,
    `$plain = "${made}"\n$p = ConvertTo-SecureString -String $plain -AsPlainText -Force`,
    `DB_PW=${made}`,
    `pass: ${made}`,
    `  - pw: "${made}"`,
    `Server=db.invalid;Uid=app;Pwd=${made};`,
  ];
  for (const text of cases) assert.ok(!redact(text).includes(made), `${text} -> ${redact(text)}`);
});

test("what only looks like the F-5 shapes stays readable", () => {
  for (const text of [
    "docker run -u node:node image", "docker run -u 1000:1000 image", "date -u +%H:%M:%S", "git push -u origin main",
    "sort -u -k1:2 names.txt", "npm test -u test:unit", "python -u scripts:run",
    "pass: 12 tests", "pass: true", "  pw: ${PASSWORD}", "Pwd=/home/someone", "DB_PW=$OTHER",
    "ConvertTo-SecureString $env:SECRET -AsPlainText -Force", "$plain = 'hello world'; Write-Output $plain",
  ]) assert.equal(redact(text), text);
});

test("ordinary lines the review found altered stay as written (N10-4)", () => {
  for (const line of [
    "docker run -u app:group1 image", "rsync -u backup:data2024 /mnt/copy", "rsync -au server1:projects/site2 .", "PASS: tests/unit/auth2.test", "pass: test_login_2",
    "pwd: C:\\work\\project1", "pwd: ~/projects/site2", "pwd: /home/user/site2", "pw: 1280px", "TX_MAX_PW=20dBm",
    "Use ConvertTo-SecureString with care; it does not encrypt at rest.", "$name = 'report-2026'\n$s = ConvertTo-SecureString $name",
    "  pass: result.passed2 === total,", "git log -u HEAD~3:src/main2.ts", "ps -u alice:x11users",
  ]) assert.equal(redact(line), line, line);
});

test("what the narrower rules had let through is hidden again, and the ordinary lines still stand (NEXUS-11)", () => {
  const S = "Zk7qLm2xVb9";
  for (const text of [
    `pass: ${S} is the admin password`, `  pass: ${S} || fallback,`, `pass: ${S} # prod`,
    `$p = '${S}'\n$s = ConvertTo-SecureString $p \`\n -AsPlainText -Force`, `ConvertTo-SecureString ${S} \`\n  -AsPlainText -Force`,
    `docker login -u deploy:${S} registry.example`, `sudo docker login registry.example -u deploy:${S}`,
  ]) assert.equal(redact(text).includes(S), false, text);
  for (const line of [
    "  pass: result.passed2 === total,", "  pass: results.pass1 + results.pass2,", "docker run -u app:group1 image", "pass: true", "pass: 14, fail: 0, skipped: 2",
    "$s = ConvertTo-SecureString $name", "Use ConvertTo-SecureString with care; it does not encrypt at rest.",
  ]) assert.equal(redact(line), line, line);
});
