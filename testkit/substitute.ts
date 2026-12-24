// Test-kit only: starts the substitute browser (substitute-browser.ts) where NEXUS would start a browser, through the
// launcher's `host` hook. Nothing in the product knows of it.
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { ProcessSpec } from "../src/execution/process.ts";
import type { Behaviour } from "./substitute-browser.ts";
import type { ElementFixture, Fixture } from "./substitute-page.ts";

export type { Behaviour, ElementFixture, Fixture };

const PROGRAM = fileURLToPath(new URL("./substitute-browser.ts", import.meta.url));

/** The configured "browser" of a substitute run: Node itself, which is there and is nobody's personal browser. */
export const SUBSTITUTE_EXECUTABLE = process.execPath;

/** The browser's own switches stay at the end, as a host of a real browser would leave them. */
export const substituteHost = (behaviour: Behaviour = {}) => (spec: ProcessSpec): ProcessSpec => ({
  ...spec,
  executable: process.execPath,
  args: ["--disable-warning=ExperimentalWarning", PROGRAM, `--substitute=${JSON.stringify(behaviour)}`, ...spec.args],
});

/** Answers with a page of the substitute. */
export function fixture(res: ServerResponse, page: Fixture): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(JSON.stringify(page));
}
