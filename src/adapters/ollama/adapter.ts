/**
 * The provider adapter for Ollama (NEXUS-15): a model that runs on this computer, asked over Ollama's own documented HTTP interface
 * (GET /api/version, GET /api/tags, POST /api/chat; read 2026-12-21). It starts no program: Ollama is already running, or the run says that it is
 * not. The model has no tools of its own. It is offered NEXUS's tools and every request for one goes through the ToolPort this adapter is
 * given, which is NEXUS: the connection is a MEDIATED one, and the supervisor holds it to that as it holds the stand-in.
 *
 * Tested here against a stand-in for the HTTP interface only: Ollama is not installed on the computer this was written on. UNVERIFIED until the
 * owner's first run: the words of Ollama's refusal when a model takes no tools (the documentation does not give them; whatever it answers is
 * shown), and how a model served from Ollama's cloud is listed by a local server (the documented `remote_host` field and the `cloud` name are
 * both read, and such a model is never called local).
 */
import type { BillingSource, ProviderAdapter, ProviderEvent, ProviderRequest, ToolPort } from "../../providers/types.ts";
import { OLLAMA_ENDPOINT, ollamaModels, type HttpReply, type OllamaHttp, type OllamaModel } from "../../providers/program-facts.ts";
import { answerDocument } from "../codex/adapter.ts";

// Ollama's address, how it is asked and how its list of models is read are in providers/program-facts.ts, for the same reason as Codex's.
export { OLLAMA_ENDPOINT, ollamaModels, type HttpReply, type OllamaHttp, type OllamaModel };
import { documentSchemaForTask, taskWithContract } from "../claude-code/envelope.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
/** Turns in a row that bring nothing new after which a model is taken to be going nowhere. */
const STALE_TURNS = 3;
const str = (v: unknown, max = 300): string => (typeof v === "string" ? v : "").slice(0, max);
const whole = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const refusal = (r: HttpReply): string => str(obj(r.json).error) || `status ${r.status}`;

export interface OllamaAdapterOptions {
  http: OllamaHttp;
  maxTurns?: number;
  /** What a model on Ollama's cloud is paid from, if the owner allowed it; such a model is otherwise refused by the billing test. */
  remoteBilling?: BillingSource;
}

export function ollamaAdapter(o: OllamaAdapterOptions): ProviderAdapter {
  return {
    id: "ollama", transport: "live", reportsCost: false,
    start(request: ProviderRequest, tools: ToolPort) {
      const stop = new AbortController();
      const abort = (): void => stop.abort();
      request.signal.addEventListener("abort", abort, { once: true });
      let asked = false;
      const no = (reason: string, blocked = false): ProviderEvent => ({ type: "failed", blocked, reason: reason.slice(0, 300) });

      async function* events(): AsyncGenerator<ProviderEvent> {
        try {
          let version: string;
          let found: OllamaModel | undefined;
          try {
            version = str(obj((await o.http("/api/version", undefined, stop.signal)).json).version, 40);
            found = ollamaModels((await o.http("/api/tags", undefined, stop.signal)).json).find((m) => m.name === request.model || m.name === `${request.model}:latest`);
          } catch {
            if (stop.signal.aborted) return;
            yield no("Ollama did not answer on this computer. Start Ollama, then run this step again.", true); return;
          }
          if (version === "") { yield no("what answered on Ollama's address did not say which version of Ollama it is"); return; }
          if (!found) { yield no(`Ollama has no model called ${request.model.slice(0, 80)} on this computer. Get it with: ollama pull ${request.model.slice(0, 80)}`, true); return; }
          const offered = tools.definitions();
          // Nothing of this is a report of the model's: Ollama was asked for its version and its list (detected), and the tools are the ones NEXUS offers.
          yield { type: "started", model: request.model, runtime: version, billing: found.remote ? o.remoteBilling ?? "unknown" : "local", tools: offered.map((t) => t.name), foreign: [],
            basis: { model: "detected", runtime: "detected", billing: "detected", tools: "configured" } };

          // The shape of the answer is in the task (NEXUS-15C, F7), and the last answer is asked for again in that shape if it did not come in it.
          const contract = documentSchemaForTask(request.prompt);
          let restated = false;
          // The one loop NEXUS drives itself has no turn limit unless the owner sets one. What ends it instead is no progress: turn
          // after turn of requests and results that have all been seen before, repeated or gone round.
          const met = new Set<string>();
          let stale = 0;
          const messages: Obj[] = [{ role: "user", content: taskWithContract(request.prompt) }];
          const toolList = offered.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
          for (let turn = 1; turn <= (o.maxTurns ?? Number.POSITIVE_INFINITY); turn += 1) {
            let reply: HttpReply;
            asked = true;
            try {
              // Restating: no tools, and Ollama's documented `format` holds the answer to the schema.
              reply = await o.http("/api/chat", { model: request.model, messages, stream: false, ...(restated ? { format: contract } : toolList.length ? { tools: toolList } : {}), ...(request.effort === undefined ? {} : { think: request.effort }) }, stop.signal);
            } catch (e) {
              if (stop.signal.aborted) return;
              yield no(`Ollama stopped answering (${(e as Error).message})`); return;
            }
            if (reply.status !== 200 || str(obj(reply.json).error) !== "") { yield no(`Ollama refused the request: ${refusal(reply)}`, reply.status === 429 || reply.status === 402 || reply.status === 401); return; }
            const body = obj(reply.json);
            const message = obj(body.message);
            // A model on this computer costs nothing; one served elsewhere does not say what it cost.
            yield { type: "usage", inputTokens: whole(body.prompt_eval_count), outputTokens: whole(body.eval_count), costUsdEstimate: found.remote ? null : 0 };
            const calls = Array.isArray(message.tool_calls) ? message.tool_calls.map(obj) : [];
            if (calls.length === 0) {
              if (body.done !== true) { yield { type: "invalid", reason: "Ollama's answer was not complete" }; return; }
              const said = str(message.content, 4_000_000);
              const output = answerDocument(said);
              if (contract !== undefined && !restated && (typeof output !== "object" || output === null || Array.isArray(output))) {
                restated = true;
                messages.push({ role: "assistant", content: said }, { role: "user", content: "Give your final answer again as the one JSON document described in the task, and nothing else." });
                continue;
              }
              yield { type: "completed", output, turns: turn };
              return;
            }
            messages.push({ role: "assistant", content: str(message.content, 4_000_000), tool_calls: message.tool_calls });
            let fresh = false;
            for (const [i, call] of calls.entries()) {
              const fn = obj(call.function);
              const name = str(fn.name, 80);
              // Documented as an object; a string of JSON is read as one too.
              const input = typeof fn.arguments === "string" ? answerDocument(fn.arguments) : fn.arguments ?? {};
              yield { type: "tool-use", callId: `${turn}-${i}`, tool: name, input };
              const result = await tools.call(name, input);
              messages.push({ role: "tool", tool_name: name, content: result.ok ? result.content : `refused: ${result.content}` });
              const seen = JSON.stringify([name, input, result.ok, result.content]);
              if (!met.has(seen)) { met.add(seen); fresh = true; }
            }
            stale = fresh ? 0 : stale + 1;
            if (stale >= STALE_TURNS) { yield no("the model brought nothing new for three turns running (the same requests with the same results), so it was stopped as making no progress"); return; }
          }
          yield { type: "failed", blocked: false, reason: "the model did not finish within the turns a run may take", limit: "turns", turns: o.maxTurns ?? 0 };
        } finally {
          request.signal.removeEventListener("abort", abort);
        }
      }
      // No program of the owner's account is started by this adapter; until the model is asked, the run has cost nothing.
      return { events: events(), ran: () => asked, cancel: () => { stop.abort(); } };
    },
  };
}
