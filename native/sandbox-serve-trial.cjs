// A readiness trial (src/isolation/readiness.ts), run inside a sandbox as a development server would be: it listens on
// 127.0.0.1, asks itself, prints the answer and ends. The sandbox has no network, so it is answered only if the program
// could use the two pipes NEXUS gave it (src/execution/gateway.ts). NEXUS never runs this file outside a sandbox.
const { createServer } = require("node:http");

const server = createServer((request, response) => response.end("SERVED " + request.url));
server.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
server.listen(0, "127.0.0.1", async () => {
  const answer = await fetch("http://127.0.0.1:" + server.address().port + "/self", { signal: AbortSignal.timeout(10_000) });
  console.log(await answer.text());
  server.closeAllConnections();
  server.close();
});
