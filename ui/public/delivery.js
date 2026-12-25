// @ts-check
// The Delivery section of Engineering Control: what is handed over with finished work. Everything an agent wrote is shown as text only.
// A link is offered only for an address of NEXUS's own computer, and opening is offered only to a browser on that computer.

import { details, el, stamp } from "./dom.js";

/** @typedef {import("../../src/ui/model.js").DeliveryView} DeliveryView */
/** @typedef {{ openDetails: Set<string>, onHost?: boolean, openDelivery?: (what: "folder" | "application") => void }} DeliveryUi */

/** @type {Record<string, string>} */
const KIND = { website: "Website", "desktop-application": "Desktop application", "command-line-tool": "Command-line tool", script: "Script", service: "Service", library: "Library", other: "Other" };
/** @type {Record<string, string>} */
const REACH = {
  "this-computer": "Runs on the computer NEXUS is on. It is not reachable from other devices.",
  "network-capable": "Built to be reached from other devices once you put it on a network yourself. NEXUS does not publish it.",
  "not-applicable": "Not an application that runs by itself.",
};
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/\S*)?$/;

/** @param {string} title @param {string[]} items @param {string} [none] */
const list = (title, items, none) => (items.length === 0 && !none ? null
  : el("div", { class: "delivery-part" }, el("h5", { text: title }), items.length ? el(title === "Start it" || title === "Install" ? "ol" : "ul", null, ...items.map((t) => el("li", { text: t }))) : el("p", { class: "quiet", text: none ?? "" })));

/** @param {DeliveryView} d @param {DeliveryUi} ui @returns {Node | null} */
function openButtons(d, ui) {
  if (!ui.onHost || !ui.openDelivery) return el("p", { class: "note-line", text: "To open the folder or the application, use NEXUS on the computer it runs on: this browser is elsewhere, and nothing there is made reachable from here." });
  const address = d.instructions?.address;
  return el("div", { class: "actions" },
    d.application ? el("button", { type: "button", class: "primary", text: "Open application", title: `Opens ${d.application} in this computer's browser`, onclick: () => ui.openDelivery?.("application") }) : null,
    d.folderThere ? el("button", { type: "button", text: "Open project folder", onclick: () => ui.openDelivery?.("folder") }) : null,
    address && LOCAL.test(address) ? link(address) : null);
}

/** @param {string} address @returns {Node} */
function link(address) {
  const a = el("a", { class: "delivery-link", text: `Open ${address}`, title: "Answers only once you have started the application" });
  a.setAttribute("href", address);
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer");
  return a;
}

/** @param {DeliveryView} d @param {DeliveryUi} ui @returns {Node} */
export function deliveryCard(d, ui) {
  const i = d.instructions;
  return el("section", { class: "card delivery", label: "Delivery" },
    el("h4", { text: d.final ? "Delivery" : "How it will be delivered" }),
    d.final && d.acceptedAt ? el("p", { class: "quiet", text: `Accepted ${stamp(d.acceptedAt)}` }) : null,
    i ? el("p", { class: "delivery-summary" }, el("span", { class: "tag", text: KIND[i.kind] ?? i.kind }), ` ${i.summary}`) : null,
    i ? el("p", { class: "note-line", text: REACH[i.reach] ?? "" }) : null,
    openButtons(d, ui),
    d.unusableAddress === null ? null : el("p", { class: "note-line warn-text", text: `The recorded address "${d.unusableAddress}" is not a usable address on this computer, so no link is offered.` }),
    el("p", { class: "note-line", text: d.note }),
    d.asOf ? el("p", { class: "note-line", text: `Instructions and verification describe the work as it was on ${stamp(d.asOf)}. The project folder, the files in it and what the Open buttons open are as they are now.` }) : null,
    d.changedSince.length ? el("p", { class: "note-line warn-text", text: `The folder has been changed since by: ${d.changedSince.join(", ")}. These instructions may no longer match it.` }) : null,
    el("p", { class: "quiet" }, "Project folder: ", el("code", { text: d.folder }), d.folderThere ? "" : " (not found now)"),
    i ? list("Prerequisites", i.prerequisites, "None recorded.") : null,
    i ? list("Install", i.install, "Nothing to install was recorded.") : null,
    i ? list("Start it", i.launch) : null,
    i ? list("Use it", i.use) : null,
    list("Known limitations", d.limitations, i ? "None recorded." : undefined),
    details(ui.openDetails, "delivery-files", `Delivered files (${d.files.length})`,
      el("ul", { class: "delivery-files" }, ...d.files.map((f) => el("li", null, el("code", { text: f.path }), ` ${f.description}`, f.there ? null : el("span", { class: "tag warn", text: "Not found now" }), f.changedBy ? el("span", { class: "tag warn", text: `Changed later by ${f.changedBy}` }) : null)))),
    details(ui.openDetails, "delivery-verification", `Verification: ${d.verification.filter((v) => v.result === "met").length} of ${d.verification.length} requirements met`,
      el("p", { text: d.review ? `Independent review: ${d.review === "pass" ? "passed" : "failed"}.` : "No review is on record." }),
      el("ul", null, ...d.verification.map((v) => el("li", null, el("strong", { text: `${v.result === "met" ? "Met" : v.result === "unmet" ? "Not met" : v.result === "unverified" ? "Could not be checked" : v.result === "unclear" ? "Reported not met, cause not established" : "Not recorded"}: ` }), v.text)))));
}
