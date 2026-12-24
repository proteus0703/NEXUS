/**
 * Which addresses a browser session may talk to, and everything the browser is told so that it enforces that itself.
 * Loopback is not a safe place: the NEXUS control server listens there, so only the allowed ORIGINS pass, port and all.
 *
 * The layers, each closing what the others cannot see:
 * 1. the gate (gate.ts) as the only proxy, for every address including loopback, and no name resolution at all: this one
 *    is enforced on the browser process, whatever inside it connects;
 * 2. request interception on every target (network.ts);
 * 3. a connect-src policy added to documents and worker scripts, because interception does not see WebSockets;
 * 4. profile preferences that stop speculative loading, which interception does not see either;
 * 5. no shared workers, no service workers, no WebRTC.
 */

/** An http(s) URL whose origin is one of `allowed`. */
export function originAllowed(url: string, allowed: readonly string[]): boolean {
  const parsed = parse(url);
  if (!parsed) return false;
  return allowed.some((entry) => parse(entry)?.origin === parsed.origin);
}

function parse(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch { return null; }
}

/**
 * The Content-Security-Policy added to what is loaded. It restricts WebSockets to the allowed origins; http(s) is left
 * open here so that those requests reach interception, which refuses them and records that it did.
 */
export function contentPolicy(allowed: readonly string[]): string {
  const sockets = allowed.flatMap((entry) => {
    const url = parse(entry);
    return url ? [`${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`] : [];
  });
  return ["connect-src http: https: data: blob:", ...sockets].join(" ");
}

/**
 * Switches that remove or weaken the browser's own sandbox, or put another program in front of one of its processes. A
 * browser is never started with one, whoever added it. Chrome takes --name, -name and, on Windows, /name in any case.
 * This is a check of the command line NEXUS starts: whether the sandbox then works is the browser's and the system's doing.
 */
const SANDBOX_WEAKENING = /^(--?|\/)(no-sandbox|no-sandbox-and-elevated|disable-sandbox|disable-setuid-sandbox|disable-namespace-sandbox|disable-seccomp-sandbox|disable-seccomp-filter-sandbox|disable-gpu-sandbox|disable-site-isolation-trials|allow-no-sandbox-job|no-zygote|no-zygote-sandbox|single-process|in-process-gpu|renderer-cmd-prefix|utility-cmd-prefix|gpu-launcher|ppapi-plugin-launcher)(=|$)/i;
export const weakensSandbox = (arg: string): boolean => SANDBOX_WEAKENING.test(arg);

/** Command-line switches that leave the browser one way out: the gate of its own session (gate.ts). */
export function networkFlags(gatePort: number): string[] {
  return [
    `--proxy-server=127.0.0.1:${gatePort}`,
    // Nothing goes past the gate: this takes away Chrome's habit of connecting to loopback and link-local directly.
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1",
    // UDP would not pass a proxy, so there is to be none.
    "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic", "--dns-prefetch-disable",
    "--disable-shared-workers",
    // The last two switch off the media router, which looks for cast devices on the local network and connects to them from
    // the browser process: past the proxy, in no log (test/browser/own-sockets.test.ts).
    // The Reporting API uploads from outside any page, where nothing can intercept it. Those after the first two are
    // Chrome's own calls home (time, optimisation hints, real-time safe browsing, asking whether the search engine's AI
    // mode is offered, and a connection made ready to the search engine): the gate would refuse them, but they would then
    // be in the run's network log as if the application had made them.
    "--disable-features=Reporting,NetworkErrorLogging,NetworkTimeServiceQuerying,OptimizationHints,HashPrefixRealTimeLookups,AimEnabled,PreconnectToSearch,MediaRouter,DialMediaRouteProvider",
    "--no-pings", "--deny-permission-prompts",
  ];
}

/** Written into the new profile before Chrome starts. */
export const PROFILE_PREFERENCES = {
  // Never preload, prefetch, prerender or preconnect.
  net: { network_prediction_options: 2 },
  webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
  // No account and no lookups with Google: neither could get out, and both would try.
  signin: { allowed: false, allowed_on_next_startup: false },
  safebrowsing: { enabled: false },
};

/** Run in every document before its own scripts. A second line behind the switches above, not a boundary by itself. */
export const REMOVE_PEER_CONNECTIONS = `for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
  try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch {}
}`;
