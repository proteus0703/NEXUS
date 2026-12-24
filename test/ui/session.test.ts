// The browser side of the access key: taken from the address once, removed from it, kept for this tab only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeKey, accessKey, deviceStore, identityStore, sessionStore } from "../../ui/public/session.js";

const KEY = "ab".repeat(32);
function browser(hash: string, stored: Record<string, string> = {}) {
  const replaced: string[] = [];
  const data = new Map(Object.entries(stored));
  return {
    location: { hash, pathname: "/" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => { replaced.push(url); } },
    storage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } },
    replaced, data,
  };
}

test("a key in the address is remembered and removed from the address bar", () => {
  const b = browser(`#key=${KEY}`);
  assert.equal(takeKey(b.location, b.history, b.storage), KEY);
  assert.deepEqual(b.replaced, ["/"]);
  assert.equal(b.data.get("nexus-access-key"), KEY);
});

test("after a reload the remembered key is used and the address is left alone", () => {
  const b = browser("#DEMO-1/A-2", { "nexus-access-key": KEY });
  assert.equal(takeKey(b.location, b.history, b.storage), KEY);
  assert.deepEqual(b.replaced, []);
});

test("a newer key replaces an older one", () => {
  const b = browser(`#key=${KEY}`, { "nexus-access-key": "cd".repeat(32) });
  assert.equal(takeKey(b.location, b.history, b.storage), KEY);
});

test("anything that is not a whole key is ignored", () => {
  for (const hash of ["", "#key=", "#key=abc", `#key=${KEY}x`, `#other=${KEY}`, "#DEMO-1/A-2"]) {
    const b = browser(hash);
    assert.equal(takeKey(b.location, b.history, b.storage), null, hash);
    assert.equal(b.data.size, 0);
  }
});

test("a browser that refuses storage still works for this page load", () => {
  const b = browser(`#key=${KEY}`);
  const refuse = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(takeKey(b.location, b.history, refuse), KEY);
});

test("an address with another installation's identity changes nothing that is kept, and is said; clearing the site's data is what replaces", () => {
  const data = new Map<string, string>();
  const localStorage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  const win = (hash: string) => ({ localStorage, location: { hash, pathname: "/" }, history: { replaceState: () => {} } }) as never;
  const [a, b] = ["A".repeat(87), "B".repeat(87)];
  const identity = () => identityStore(win(""));
  accessKey(win(`#key=${"ab".repeat(32)}&id=${a}`));
  assert.equal(data.get("nexus-identity"), undefined, "not kept until the NEXUS answering has shown it holds it");
  identity().set(identity().get()!); // as channel.js does then
  sessionStore(win("")).set("session-token");
  deviceStore(win("")).set("device-token");

  let refused = 0;
  const before = [...data];
  assert.equal(accessKey(win(`#key=${"cd".repeat(32)}&id=${b}`), () => { refused += 1; }), "ab".repeat(32));
  assert.deepEqual([refused, identity().get()], [1, a]);
  assert.deepEqual([...data], before);

  accessKey(win(`#key=${"ef".repeat(32)}&id=${a}`), () => { refused += 1; });
  assert.deepEqual([refused, data.get("nexus-access-key")], [1, "ef".repeat(32)], "the same installation's new address: taken");

  data.clear(); // the owner clears this site's data
  identity().set(b);
  assert.equal(identity().get(), b);
});
