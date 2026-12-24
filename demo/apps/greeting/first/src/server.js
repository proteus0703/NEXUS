// Synthetic test application: a one-page greeting tool served on this computer only.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { greet } from "./greet.js";

const file = (name) => readFileSync(new URL(`./web/${name}`, import.meta.url));
const pages = { "/": ["text/html; charset=utf-8", file("index.html")], "/app.js": ["text/javascript; charset=utf-8", file("app.js")] };

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const page = pages[url.pathname];
  if (page) { res.writeHead(200, { "Content-Type": page[0] }); res.end(page[1]); return; }
  if (url.pathname === "/greet") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(greet(url.searchParams.get("name") ?? "")));
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => console.log(`listening on http://127.0.0.1:${server.address().port}/`));
