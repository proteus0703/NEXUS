/**
 * Stop requests from NEXUS's launcher (NEXUS-08, D2). A NEXUS started without administrator rights shares no console with
 * the window it was started from, so it gets no Ctrl+C: the launcher (native/launch.cs) writes a line on standard input
 * instead, one for each Ctrl+C, and sets NEXUS_STOP_CHANNEL so that NEXUS listens. The launcher going away without a line
 * is a request too. Without that variable standard input is not touched.
 */
export const STOP_LINE = "nexus-stop";

export interface Input {
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end" | "error", listener: () => void): unknown;
}

/** True when it listens. */
export function listenForStop(input: Input, stop: () => void, env: Record<string, string | undefined> = process.env): boolean {
  if (env.NEXUS_STOP_CHANNEL !== "stdin") return false;
  let rest = "";
  let asked = false;
  let gone = false;
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = (lines.pop() as string).slice(-200);
    for (const line of lines) {
      if (line.replace(/\r$/, "") !== STOP_LINE) continue;
      asked = true;
      stop();
    }
  });
  const ended = (): void => {
    if (gone || asked) return;
    gone = true;
    stop();
  };
  input.on("end", ended);
  input.on("error", ended);
  return true;
}
