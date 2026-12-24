// Guards for the type-checking policy: strict compiler settings, nothing excluded, no suppressions, no explicit `any`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["src", "test", "testkit", "demo", "tools"];
const SELF = "test/typing.test.ts";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}
const files = DIRS.flatMap((d) => sources(join(ROOT, d))).filter((f) => relative(ROOT, f).replaceAll("\\", "/") !== SELF);

test("the TypeScript configuration is strict and excludes nothing", () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as { compilerOptions: Record<string, unknown>; include?: string[]; exclude?: string[]; files?: string[] };
  assert.equal(cfg.compilerOptions.strict, true);
  assert.equal(cfg.compilerOptions.noEmit, true);
  assert.equal(cfg.compilerOptions.noUncheckedIndexedAccess, true);
  assert.notEqual(cfg.compilerOptions.skipLibCheck, true, "library declarations are checked too");
  for (const weakened of ["noImplicitAny", "strictNullChecks", "strictFunctionTypes", "alwaysStrict", "noImplicitThis"]) {
    assert.notEqual(cfg.compilerOptions[weakened], false, `${weakened} must not be switched off`);
  }
  assert.equal(cfg.exclude, undefined, "nothing may be excluded from checking");
  assert.deepEqual([...(cfg.include ?? [])].sort(), [...DIRS].sort(), "source, tests, test-kit, fixtures (under test) and demo are all checked");
});

test("no type-error suppression comments", () => {
  const offenders = files.filter((f) => /@ts-(ignore|nocheck|expect-error)/.test(readFileSync(f, "utf8")));
  assert.deepEqual(offenders.map((f) => relative(ROOT, f)), []);
});

test("no explicit `any` in source, tests, test-kit or demo", () => {
  const anyType = /(:\s*any\b|\bas any\b|<any[,>]|\bany\[\]|\(any\b|\bany>)/;
  const hits: string[] = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => { if (anyType.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});

test("the package declares exactly the two authorised development dependencies and no runtime dependency", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.devDependencies as object).sort(), ["@types/node", "typescript"]);
  for (const [name, version] of Object.entries(pkg.devDependencies as Record<string, string>)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must be pinned to an exact version`);
  }
});

test("the project stays private and carries the Apache-2.0 licence text", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
  assert.equal(pkg.private, true, "the package must not be publishable");
  assert.equal(pkg.license, "Apache-2.0");
  const text = readFileSync(join(ROOT, "LICENSE"), "utf8");
  assert.match(text, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(text, /END OF TERMS AND CONDITIONS/);
});

// ---- the browser script (ui/public) is checked by a second, equally strict configuration -------------------------------------------

const UI_DIR = join(ROOT, "ui", "public");
const uiScripts = readdirSync(UI_DIR).filter((n) => n.endsWith(".js"));

test("the browser scripts are type-checked strictly by tsconfig.ui.json, which excludes nothing", () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, "tsconfig.ui.json"), "utf8")) as { compilerOptions: Record<string, unknown>; include?: string[]; exclude?: string[]; files?: string[] };
  assert.equal(cfg.compilerOptions.strict, true);
  assert.equal(cfg.compilerOptions.checkJs, true);
  assert.equal(cfg.compilerOptions.allowJs, true);
  assert.equal(cfg.compilerOptions.noEmit, true);
  assert.equal(cfg.compilerOptions.noUncheckedIndexedAccess, true);
  assert.notEqual(cfg.compilerOptions.skipLibCheck, true);
  for (const weakened of ["noImplicitAny", "strictNullChecks", "strictFunctionTypes", "alwaysStrict", "noImplicitThis"]) assert.notEqual(cfg.compilerOptions[weakened], false, weakened);
  assert.equal(cfg.exclude, undefined);
  assert.equal(cfg.files, undefined);
  assert.deepEqual(cfg.include, ["ui/public"]);
  assert.ok(!(JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as { include: string[] }).include.some((p) => p.startsWith("ui")), "ui/public stays out of the main configuration");
});

test("the typecheck script runs both configurations", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.typecheck ?? "", /tsc --noEmit -p tsconfig\.json/);
  assert.match(pkg.scripts.typecheck ?? "", /tsc --noEmit -p tsconfig\.ui\.json/);
});

test("every browser script opts in to checking and carries no suppression or `any` annotation", () => {
  assert.ok(uiScripts.length >= 2);
  for (const name of uiScripts) {
    const text = readFileSync(join(UI_DIR, name), "utf8");
    assert.match(text.split("\n")[0] ?? "", /^\/\/ @ts-check\s*$/, `${name} must start with // @ts-check`);
    assert.doesNotMatch(text, /@ts-(ignore|nocheck|expect-error)/, `${name} must not suppress type errors`);
    assert.doesNotMatch(text, /@(?:type|param|returns?|typedef|template|property|prop|satisfies)\b[^\n]*\{[^}\n]*\bany\b/, `${name} must not annotate with any`);
    assert.doesNotMatch(text, /\bas\s+any\b/, name);
  }
  assert.doesNotMatch(readFileSync(join(ROOT, "tsconfig.ui.json"), "utf8"), /@ts-/);
});
