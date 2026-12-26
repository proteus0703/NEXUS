// What the guide's pictures show, step by step (see guide-screenshots.ts, which runs this).
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Page { send<T>(method: string, params?: Record<string, unknown>): Promise<T> }
export interface Stage { page: Page; address: string; port: number; key: string; out: string; fail(on: boolean): void; /** Only the setup wizard's pictures, on a new installation of their own. */ wizard?: boolean; /** Paths of this computer and the demonstration paths shown in their place. */ paths: Array<[string, string]>; /** Where the invented projects' folders are made. */ projects: string }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Finds what is meant in the page: a CSS selector (`2nd=` for its second match), or `text=` the words on a visible control. An open dialog is looked in first. */
const FIND = `((what) => {
  const seen = (e) => e && e.getClientRects().length > 0;
  const scopes = [...document.querySelectorAll("dialog[open]")].reverse().concat([document]);
  for (const scope of scopes) {
    if (what.startsWith("aria=")) {
      const hit = [...scope.querySelectorAll("[aria-label]")].filter(seen).find((e) => e.getAttribute("aria-label").startsWith(what.slice(5)));
      if (hit) return hit;
    } else if (what.startsWith("text=")) {
      const words = what.slice(5);
      const all = [...scope.querySelectorAll("button,summary,a,label,h2,h3,h4,h5,h6,p,legend,[role=tab],[role=menuitem],[role=option]")].filter(seen);
      const hit = all.find((e) => e.textContent.trim() === words) ?? all.find((e) => e.textContent.trim().startsWith(words));
      if (hit) return hit;
    } else if (what.startsWith("2nd=")) {
      const hit = [...scope.querySelectorAll(what.slice(4))].filter(seen)[1];
      if (hit) return hit;
    } else {
      const hit = [...scope.querySelectorAll(what)].find(seen);
      if (hit) return hit;
    }
  }
  return null;
})`;

export async function script(s: Stage): Promise<void> {
  const ev = async <T>(expression: string): Promise<T> => {
    const r = await s.page.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const q = (what: string): string => `${FIND}(${JSON.stringify(what)})`;
  const dump = (): Promise<string> => ev<string>(`(() => {
    const seen = (e) => e.getClientRects().length > 0;
    const scope = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document;
    return [...scope.querySelectorAll("button,summary,input,select,textarea,h1,h2,h3,h4,legend")].filter(seen)
      .map((e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.name ? "[name=" + e.name + "]" : "") + " " + (e.tagName === "SELECT" ? [...e.options].map((o) => o.value + "=" + o.textContent).join("|") : (e.getAttribute("aria-label") ?? e.textContent ?? "").trim().slice(0, 60))).join("\\n");
  })()`);
  const wait = async (what: string, ms = 8000): Promise<void> => {
    for (let t = 0; t < ms; t += 100) { if (await ev<boolean>(`!!${q(what)}`)) return; await sleep(100); }
    const { data } = await s.page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(s.out, "failed.png"), Buffer.from(data, "base64"));
    throw new Error(`not found: ${what}\nWhat is there:\n${await dump()}`);
  };
  const click = async (what: string): Promise<void> => {
    await wait(what);
    for (let t = 0; t < 8000 && await ev<boolean>(`${q(what)}.disabled === true`); t += 100) await sleep(100);
    await ev(`${q(what)}.click()`); await sleep(500); };
  const fill = async (what: string, value: string): Promise<void> => {
    await wait(what);
    await ev(`(() => { const e = ${q(what)}; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await sleep(300);
  };
  const size = async (width: number, height: number, mobile = false): Promise<void> => {
    await s.page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    await sleep(400);
  };
  const scrollTo = async (what: string): Promise<void> => { await wait(what); await ev(`${q(what)}.scrollIntoView({ block: "center" })`); await sleep(300); };

  /** Draws a box round each thing, its number beside it and an arrow from the number to the box, takes the picture, and removes the marks. */
  const shot = async (name: string, marks: string[] = []): Promise<void> => {
    for (const m of marks) await wait(m);
    // Where the throwaway instance really is says where the computer is: each path is replaced on the page by a demonstration one.
    await ev(`(() => {
      document.querySelectorAll(".toast").forEach((t) => t.remove());
      const paths = ${JSON.stringify(s.paths)};
      const neutral = (text) => paths.reduce((t, [real, shown]) => t.split(real).join(shown).split(real.replaceAll("\\\\", "/")).join(shown.replaceAll("\\\\", "/")), text);
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) if (neutral(n.nodeValue) !== n.nodeValue) n.nodeValue = neutral(n.nodeValue);
      for (const e of document.querySelectorAll("input,textarea")) if (e.type !== "file" && neutral(e.value) !== e.value) e.value = neutral(e.value);
      for (const e of document.querySelectorAll("[title]")) e.title = neutral(e.title);
    })()`);
    const left = await ev<string[]>(`(() => {
      const all = document.body.innerText + [...document.querySelectorAll("input,textarea")].map((e) => e.value).join(" ");
      return ${JSON.stringify(s.paths.map(([real]) => real))}.filter((real) => all.includes(real) || all.includes(real.replaceAll("\\\\", "/")));
    })()`);
    if (left.length) throw new Error(`${name}: a path of this computer is still on the page`);
    await ev(`(() => {
      const layer = document.createElement("div");
      layer.id = "guide-marks"; layer.setAttribute("popover", "manual");
      Object.assign(layer.style, { position: "fixed", inset: "0", width: "100vw", height: "100vh", margin: "0", padding: "0", border: "0", background: "transparent", pointerEvents: "none", overflow: "hidden" });
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("width", innerWidth); svg.setAttribute("height", innerHeight);
      const add = (tag, attributes, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attributes)) n.setAttribute(k, v); if (text) n.textContent = text; svg.append(n); return n; };
      const marker = add("marker", { id: "tip", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" });
      const head = document.createElementNS(NS, "path"); head.setAttribute("d", "M0 0L10 5L0 10z"); head.setAttribute("fill", "#ffb000"); marker.append(head);
      const placed = [];
      const boxes = ${JSON.stringify(marks)}.map((what) => {
        const r = ${FIND}(what).getBoundingClientRect();
        return { x: Math.max(2, r.left - 4), y: Math.max(2, r.top - 4), w: Math.min(innerWidth - 4, r.right + 4) - Math.max(2, r.left - 4), h: Math.min(innerHeight - 4, r.bottom + 4) - Math.max(2, r.top - 4) };
      });
      // A number never sits on a marked thing or another number, and if it can be helped on no control and no words.
      const scope = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document;
      const rects = (list) => list.map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height })).filter((r) => r.w > 0 && r.h > 0);
      const controls = rects([...scope.querySelectorAll("button,input,select,textarea,summary,a,[role=tab]")].map((e) => e.getBoundingClientRect()));
      const words = [];
      const texts = document.createTreeWalker(scope === document ? document.body : scope, NodeFilter.SHOW_TEXT);
      for (let n = texts.nextNode(); n; n = texts.nextNode()) {
        if (!n.nodeValue.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(n); words.push(...rects([...range.getClientRects()]));
      }
      const touches = (list, x, y) => list.some((b) => x + 12 > b.x && x - 12 < b.x + b.w && y + 12 > b.y && y - 12 < b.y + b.h);
      const inside = (x, y) => x >= 13 && x <= innerWidth - 13 && y >= 13 && y <= innerHeight - 13;
      const covered = (x, y) => words.reduce((sum, b) => sum + Math.max(0, Math.min(x + 12, b.x + b.w) - Math.max(x - 12, b.x)) * Math.max(0, Math.min(y + 12, b.y + b.h) - Math.max(y - 12, b.y)), 0);
      boxes.forEach((box, i) => {
        add("rect", { x: box.x, y: box.y, width: box.w, height: box.h, rx: 6, fill: "rgba(255,176,0,0.10)", stroke: "#ffb000", "stroke-width": 2.5 });
        const mid = box.y + box.h / 2, centre = box.x + box.w / 2, right = box.x + box.w, bottom = box.y + box.h;
        const spots = [];
        for (const gap of [28, 44, 64, 90]) {
          for (const at of [mid, box.y + 8, bottom - 8]) spots.push([box.x - gap, at, box.x, at], [right + gap, at, right, at]);
          for (const at of [centre, box.x + 16, right - 16]) spots.push([at, box.y - gap, at, box.y], [at, bottom + gap, at, bottom]);
        }
        // In a narrow margin, against the edge of the window: over the box's outline and nothing of what is in it.
        if (box.x >= 16 && box.x < 41) for (const at of [mid, box.y + 8, bottom - 8]) spots.push([13, at, 13, at]);
        // Last of all the corners of its own box, where a number covers only its own outline.
        const corners = [[box.x, box.y], [right, box.y], [box.x, bottom], [right, bottom]].map(([x, y]) => [x, y, x, y]);
        const others = boxes.filter((_, k) => k !== i).map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
        const free = ([x, y]) => inside(x, y) && !placed.some(([px, py]) => Math.hypot(px - x, py - y) < 30) && !touches(others, x, y);
        const own = [box];
        // Nor does its arrow run across another control on the way.
        const path = ([x, y, tx, ty]) => [0.25, 0.5, 0.75].every((f) => !controls.some((b) => { const px = x + (tx - x) * f, py = y + (ty - y) * f; return px > b.x && px < b.x + b.w && py > b.y && py < b.y + b.h && !(b.x >= box.x && b.x + b.w <= box.x + box.w && b.y >= box.y && b.y + b.h <= box.y + box.h); }));
        const beside = (c) => free(c) && !touches(own, c[0], c[1]) && !touches(controls, c[0], c[1]) && path(c);
        // Beside the box where nothing is covered; else wherever, off every control, the fewest words are.
        const allowed = [...spots.filter(beside), ...corners.filter((c) => free(c) && !touches(controls, c[0], c[1]))];
        const spot = allowed.sort((a, b) => covered(a[0], a[1]) - covered(b[0], b[1]))[0] ?? corners.find(free) ?? corners[0];
        placed.push(spot);
        const [x, y, tx, ty] = spot;
        if (Math.hypot(tx - x, ty - y) > 16) add("line", { x1: x + (tx - x) * 0.4, y1: y + (ty - y) * 0.4, x2: tx, y2: ty, stroke: "#ffb000", "stroke-width": 2.5, "marker-end": "url(#tip)" });
        add("circle", { cx: x, cy: y, r: 13, fill: "#ffb000", stroke: "#111", "stroke-width": 1.5 });
        add("text", { x, y: y + 5, "text-anchor": "middle", "font-family": "sans-serif", "font-size": 14, "font-weight": 700, fill: "#111" }, String(i + 1));
      });
      layer.append(svg); document.body.append(layer); layer.showPopover();
    })()`);
    await sleep(150);
    const { data } = await s.page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(s.out, `${name}.png`), Buffer.from(data, "base64"));
    await ev(`document.getElementById("guide-marks").remove()`);
    console.log(`picture: ${name}`);
  };

  /** The first-run setup: skipped all through, then gone through leaving something undone. */
  async function wizard(): Promise<void> {
    await size(1366, 960);
    await shot("wizard-find", ["text=Scan this computer", "text=Skip for now", "text=Add later"]);
    for (let i = 0; i < 3; i++) await click("text=Skip for now");
    await wait("text=Create your first project");
    await shot("wizard-ready-skipped", ["text=Still outstanding", "text=Create your first project", "text=Finish"]);
    for (let i = 0; i < 3; i++) await click("text=Back");
    await click("text=Scan this computer");
    await sleep(1500);
    await shot("wizard-scan", ["text=Scan this computer", ".wizard-provider", "text=Continue"]);
    await click("text=Continue");
    await shot("wizard-setup", ["2nd=.wizard-card", "aria=Save the program location of Claude Code"]);
    await click("text=Continue");
    await click("aria=Architect provider");
    await click("text=Ollama");
    await click("aria=Implementer provider");
    await click("text=Claude Code");
    await click("aria=Implementer: I accept");
    await click("#sheet-max");
    await shot("wizard-team", ["aria=Architect provider", "aria=Implementer: I accept", "text=Save as my default team"]);
    await click("#sheet-max");
    await click("text=Save as my default team");
    await wait("aria=Give consent for Default reader");
    await click("aria=Give consent for Default reader");
    await sleep(1500);
    await scrollTo("aria=Give consent for Default builder");
    await shot("wizard-consent", ["text=I understand and accept these risks", "aria=Give consent for Default builder"]);
    await click("text=Continue");
    await wait("text=Still outstanding");
    await shot("wizard-ready-partial", ["text=Default team", "text=Still outstanding", "text=Create your first project"]);
    await click("text=Finish");
    await click("#nav-settings");
    await scrollTo("text=Open setup wizard");
    await shot("wizard-settings", ["text=Open setup wizard"]);
  }

  // No picture says where the computer it was taken on is.
  await s.page.send("Emulation.setTimezoneOverride", { timezoneId: "Etc/UTC" });
  await size(1366, 860);
  await s.page.send("Page.navigate", { url: s.address });
  await wait("input[type=password]");
  await shot("first-run", ["input[autocomplete=new-password]", "2nd=input[autocomplete=new-password]", "text=Create password"]);
  await fill("input[autocomplete=new-password]", "a guide-only passphrase");
  await ev(`(() => { for (const e of document.querySelectorAll("input[autocomplete=new-password]")) e.value = "a guide-only passphrase"; })()`);
  await ev(`document.querySelector("dialog[open] form, form").requestSubmit()`);
  await sleep(1500);
  if (s.wizard) { await wizard(); return; }
  // The setup wizard opens on a new installation; its own pictures are a run of their own.
  await click("text=Add later");
  await shot("overview", ["#btn-new-project", "#projects", "#thread-architect", "text=Engineering Control", "#btn-halt", "#mode-expert"]);
  await click("#btn-new-project");
  await fill("dialog input", "Tip calculator");
  await fill("dialog textarea", "A web page that works out a restaurant bill with its tip.\nIt runs from a file, with no server and no packages.");
  await fill("aria=Full path of the new folder", join(s.projects, "tip-calculator"));
  await shot("new-project", ["dialog input", "dialog textarea", "aria=Start from", "aria=Full path of the new folder"]);
  await scrollTo("text=Create project");
  await shot("new-project-blueprint", ["aria=Blueprint folder", "text=Browse", "text=Create project"]);
  await click("text=Create project");
  await sleep(1000);
  await shot("project-created", ["#config-architect", "#config-implementer", "#config-reviewer", "#btn-first"]);
  await click("#nav-providers");
  await sleep(800);
  await shot("providers", ["text=Refresh", "text=Claude Code: program location (optional)", "text=Look for providers", "text=Make a connection of your own"]);
  await shot("window-controls", ["#sheet-title", "#sheet-max", "#sheet-close", ".win-edge-se"]);
  await click("#sheet-max");
  await shot("window-maximised", ["#sheet-max"]);
  await click("#sheet-max");
  await click("#sheet-close");
  await click("#config-implementer");
  await sleep(800);
  await shot("role-dialog", ["aria=Provider", "aria=Model", "aria=Reasoning effort", "text=I accept that it uses", "text=Save"]);
  await click("aria=Model");
  await shot("role-model-list", ["aria=Model"]);
  await click("aria=Model");
  await click("aria=Reasoning effort");
  await shot("role-effort-list", ["aria=Reasoning effort"]);
  await click("aria=Reasoning effort");
  await click("text=I accept that it uses");
  await click("text=Save");
  await sleep(1200);
  await scrollTo("text=I understand and accept these risks");
  await shot("consent", ["text=I understand and accept these risks", "aria=Give consent for"]);
  await click("text=I understand and accept these risks");
  await click("aria=Give consent for");
  await sleep(1200);
  await shot("role-ready", ["text=Take back consent"]);
  await click("#sheet-close");
  for (const role of ["architect", "reviewer"]) {
    await click("#config-" + role);
    await click("text=I accept that it uses");
    await click("text=Save");
    await sleep(1000);
    await click("text=I understand and accept these risks");
    await click("aria=Give consent for");
    await sleep(1000);
    await click("#sheet-close");
  }
  await shot("roles-configured", ["#config-architect", "#config-implementer", "#config-reviewer"]);
  await click("#btn-first");
  await fill("dialog input", "Build the calculator page");
  await fill("dialog textarea", "Two fields, the bill and the tip percentage, show the total as you type.\n\nThe page says which currency it assumes.");
  await shot("new-assignment", ["dialog input", "dialog textarea", "text=Create assignment"]);
  await click("text=Create assignment");
  await sleep(1000);
  await shot("assignment-created", ["#btn-start", "#btn-menu-assignment"]);
  await click("#btn-start");
  await sleep(2500);
  await shot("plan-approval", ["#btn-review", "text=Your decision is needed", "text=Approve", "text=Reject"]);
  await click("text=Approve");
  await sleep(4000);
  await shot("result-approval", ["text=Accept, step 1 of 2", "text=Reject"]);
  await size(390, 844, true);
  await shot("mobile-decision", ["text=Accept, step 1 of 2", "#tab-control", "#btn-halt"]);
  await ev(`document.querySelector(".delivery").scrollIntoView({ block: "start" })`);
  await shot("mobile-delivery", ["text=Open application", "text=Open project folder"]);
  await size(1366, 860);
  await click("text=Accept, step 1 of 2");
  await sleep(800);
  await click("text=Step 2 of 2");
  await sleep(1200);
  await shot("accept-password", ["dialog[open] input[type=password]", "dialog[open] button[type=submit]"]);
  await fill("dialog[open] input[type=password]", "a guide-only passphrase");
  await click("dialog[open] button[type=submit]");
  await sleep(2000);
  await ev(`document.querySelector(".delivery")?.scrollIntoView({ block: "start" })`);
  await sleep(9000);
  await click("#max-control");
  await shot("delivery", ["text=Open application", "text=Open project folder", "text=Instructions and verification describe", "text=Start it", "text=Known limitations", "text=Delivered files"]);
  await click("text=Delivered files");
  await click("text=Verification:");
  await ev(`document.querySelector(".delivery details").scrollIntoView({ block: "start" })`);
  await shot("delivery-verification", ["text=Delivered files", "text=Verification:"]);
  await click("#max-control");

  // A second project, left waiting at its plan: what one project shows of another.
  await click("#btn-new-project");
  await fill("dialog input", "Unit converter");
  await fill("dialog textarea", "Converts between metres and feet.");
  await fill("aria=Full path of the new folder", join(s.projects, "unit-converter"));
  await click("text=Create project");
  await sleep(1500);
  for (const role of ["architect", "implementer", "reviewer"]) {
    await click("#config-" + role);
    await click("text=I accept that it uses");
    await click("text=Save");
    await sleep(1000);
    await click("text=I understand and accept these risks");
    await click("aria=Give consent for");
    await sleep(1000);
    await click("#sheet-close");
  }
  await click("#btn-first");
  await fill("dialog input", "Metres and feet");
  await fill("dialog textarea", "One field and two buttons, one for each direction.");
  await click("text=Create assignment");
  await sleep(800);
  await click("#btn-start");
  await sleep(3000);
  await ev(`[...document.querySelectorAll("#projects button")].find((b) => b.textContent.includes("Tip calculator")).click()`);
  await sleep(9000);
  await shot("isolation", ["#projects", "#btn-pending", "#nav-inbox", "text=Complete"]);
  await click("#nav-inbox");
  await shot("approvals", ["aria=Open the decision"]);
  await click("#sheet-close");
  await click("#nav-limits");
  await shot("limits", ["text=Save limits", "text=Save longest step"]);
  await click("#sheet-close");
  await click("#nav-provider-runs");
  await sleep(800);
  await shot("provider-runs", ["text=Refresh", "text=Open Providers", "text=Show what it did"]);
  await click("#sheet-close");
  await click("#btn-menu-project");
  await click("#btn-project-settings");
  await shot("project-settings", ["text=Rename", "text=Team", "text=Workspace on this computer", "text=Requirements and blueprint documents"]);
  await click("text=Show storage");
  await wait("text=Measure again");
  await ev(`[...document.querySelectorAll("dialog[open] h3")].find((h) => h.textContent === "Storage").scrollIntoView({ block: "start" })`);
  await shot("project-storage", ["text=Measure again", "text=Purge development files"]);
  await click("#sheet-close");
  await click("#btn-menu-assignment");
  await click("#btn-view-assignment");
  await shot("assignment-view", ["dialog[open] input", "dialog[open] textarea", "text=Revision history"]);
  await click("#sheet-close");
  await click("#nav-settings");
  await shot("nexus-settings", ["text=Security and sessions", "text=Change password", "text=Sign out everywhere"]);
  await click("text=Security and sessions");
  await sleep(800);
  await shot("security-sessions", ["text=Signed in:", "text=Paired devices", "text=Pair a remote device", "text=Recent security events"]);
  await click("text=Pair a remote device");
  await sleep(600);
  await fill("dialog[open] input[type=password]", "a guide-only passphrase");
  await click("dialog[open] button[type=submit]");
  await sleep(1200);
  await shot("pairing", [".auth-code", "text=Close"]);
  await ev(`document.querySelectorAll("dialog[open]").forEach((d) => d.close())`);

  // A run that ends without a finished answer: what is offered then.
  await ev(`[...document.querySelectorAll("#projects button")].find((b) => b.textContent.includes("Unit converter")).click()`);
  await sleep(1500);
  s.fail(true);
  await click("text=Approve");
  await sleep(4000);
  await shot("blocked-retry", ["text=Your decision is needed", "text=Approve", "text=Reject", "#btn-review"]);
  s.fail(false);
  await click("#btn-menu-project");
  await shot("project-menu", ["#btn-project-pause", "#btn-project-halt", "#btn-project-settings", "#btn-halt"]);
  await click("#btn-menu-project");
  await click("#btn-halt");
  await sleep(1500);
  await shot("halted", ["#halt-banner", "#btn-clear-halt"]);
  await size(390, 844, true);
  await shot("mobile-halted", ["#halt-banner", "#btn-clear-halt"]);
  await click("#btn-nav");
  await shot("mobile-navigation", ["#btn-new-project", "#projects", "#nav-inbox"]);
  await click("#nav-inbox");
  await shot("mobile-approvals", ["aria=Open the decision"]);
  await click("#sheet-close");
  await size(1366, 860);
  await click("#btn-clear-halt");
  await sleep(1500);

  await ev(`[...document.querySelectorAll("#projects button")].find((b) => b.textContent.includes("Tip calculator")).click()`);
  await sleep(1500);
  await click("#btn-menu-project");
  await click("#btn-project-settings");
  await sleep(600);
  await ev(`document.querySelector("dialog[open] #sheet-body").lastElementChild.scrollIntoView({ block: "end" })`);
  await shot("archive", ["text=Archive project"]);
  await click("text=Archive project");
  await sleep(1500);
  await click("#sheet-close");
  await click("#btn-archived");
  await shot("archived", ["#btn-archived", "#projects"]);
}
