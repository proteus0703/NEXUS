/**
 * How Ollama is reached (NEXUS-15): its own documented address on this computer, and nothing else. The Ollama adapter is
 * given this function and has no other way to send anything. The address is the loopback one and is not taken from a connection, a project or
 * the environment, so nothing a model or a project writes can point it elsewhere.
 */
import { OLLAMA_ENDPOINT, type HttpReply, type OllamaHttp } from "../providers/program-facts.ts";

export function ollamaHttp(endpoint: string = OLLAMA_ENDPOINT): OllamaHttp {
  const host = new URL(endpoint).hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") throw new TypeError("Ollama is asked on this computer only");
  return async (path, body, signal): Promise<HttpReply> => {
    const request: RequestInit = { method: body === undefined ? "GET" : "POST", signal, redirect: "error", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) };
    // The one request NEXUS itself sends anywhere, and only to this computer: the boundary scan excuses exactly this line, in this file (testkit/boundary.ts).
    const r = await fetch(`${endpoint}${path}`, request);
    let json: unknown = null;
    try { json = await r.json(); } catch { /* an answer that is not JSON has nothing to read */ }
    return { status: r.status, json };
  };
}
