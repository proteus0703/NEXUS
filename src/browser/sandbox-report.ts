/**
 * What the started browser itself says of its sandbox (chrome://sandbox). Permissions on its folder are a precondition and
 * not the answer: Chrome runs its network service without a sandbox, and says nothing, where Windows holds no sandbox
 * profile for the path the browser was started from (NEXUS-09 independent review, F-2). Windows' report only.
 */

/** The page that reports it. It needs no network and shows nothing of any project. */
export const SANDBOX_PAGE = "chrome://sandbox";

/**
 * Undefined while the report does not yet name the network service; null when the network service and every renderer are
 * reported in their sandboxes; otherwise what is not. Only the exact words of a sandboxed browser count.
 */
export function sandboxReportProblem(text: string): string | null | undefined {
  const rows = text.split("\n").map((line) => line.trim().split("\t")).filter((c) => /^\d+$/.test(c[0] ?? ""));
  const network = rows.filter(([, , name]) => name === "Network Service");
  if (network.length === 0) return undefined;
  if (network.some(([, , , sandbox]) => sandbox !== "Network")) return `it reports its network service as ${network[0]![3] || "not sandboxed"}`;
  const renderers = rows.filter(([, type]) => type === "Renderer");
  if (renderers.length === 0) return undefined;
  const open = renderers.find(([, , , , lockdown]) => lockdown !== "Lockdown");
  // With the row's own words, so that a refusal can be judged from what it says.
  return open ? `it reports a renderer that is not locked down (sandbox "${open[3] ?? ""}", lockdown "${open[4] ?? ""}", integrity "${open[5] ?? ""}")` : null;
}
