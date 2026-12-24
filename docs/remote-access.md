# Remote access, staying signed in, and unattended work

## The default: this computer only

`npm start` answers on `127.0.0.1` and nowhere else. Nothing below applies until you start NEXUS with `--remote-url`.
NEXUS installs nothing, opens no firewall port and changes no router. Those are yours to do.

Agents, provider programs, their sign-ins and your folders stay on the computer NEXUS runs on (the host). A remote browser
only shows and controls. **Browse** shows the host's folders, not those of the device in your hand.

## What every remote setup needs

- **HTTPS.** NEXUS refuses a remote address that is not `https://`.
- **A certificate your device's browser accepts.** A self-signed certificate works only if you make the device trust it; do not
  click through a certificate warning to type your password.
- **A route from the device to the host:** the same private network, a VPN, or a tunnel. You need no domain of your own and no
  particular service, and nothing is installed on the device for NEXUS itself (a VPN you choose may need its own app).
- **Operational mode** (`npm start`): there is no remote access without the owner password.

Start with the options after two dashes, for example:

```
npm start -- --remote-url https://192.168.1.20:8443 --remote-listen 192.168.1.20 --remote-cert C:\certs\nexus.pem --remote-key C:\certs\nexus.key
```

## A. NEXUS serves HTTPS itself

For a private network or a VPN address of the host.

| Option | Meaning |
|---|---|
| `--remote-url` | The address you will type on the device. The certificate must be for this name or IP address |
| `--remote-listen` | An IP address of the host, with an optional port (else the port of the URL) |
| `--remote-cert`, `--remote-key` | PEM files |
| `--remote-public` | Needed to listen on a public address or on every address (`0.0.0.0`, `::`) |

The port must differ from the one NEXUS uses on loopback (4780, unless you started it with `npm start -- --port N`). Allowing it through the host's firewall is your
step. NEXUS does not start if the certificate is expired, is for another name, or the address could expose it publicly without
`--remote-public`.

## B. Through an HTTPS reverse proxy or tunnel on the host

Give only `--remote-url`. The proxy or tunnel ends TLS and forwards to `http://127.0.0.1:4780`.

### The trusted proxy contract

NEXUS trusts a proxy only when you chose this setup (`--remote-url` without `--remote-listen`) and the proxy connects from the
host itself. The proxy must:

| It must | If it does not |
|---|---|
| send `X-Forwarded-Proto: https`, exactly that, once, **replacing** whatever the client sent | refused: `INSECURE_TRANSPORT` |
| **add** the address that connected to it at the end of `X-Forwarded-For` (or set the header to that address) | without `--remote-public`, refused when the header is missing or any entry is not a readable private address |
| keep the `Host` of the remote address, or rewrite it to the loopback address it forwards to | refused: `HOST_REFUSED` |
| keep the browser's `Origin` header | actions are refused |

NEXUS cannot check that a proxy does this. A proxy that passes a client's own `X-Forwarded-For` through **without adding to it**
lets that client claim any address: do not use one. `X-Real-IP` and `Forwarded` are never accepted in place of
`X-Forwarded-For`; a public address in them refuses the request. A proxy that sends only `Forwarded` is not supported.

Common proxies set both headers, some only when configured to. For nginx:

```
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

With several proxies in a row, every address listed must be private unless you give `--remote-public`.

A proxy that rewrites `Host` to the loopback address **and** adds no forwarding header looks like a program on the host: reads
made with a host sign-in or the launch key would be answered as local. Do not set one up that way.

**Tailscale** is one example: `tailscale serve --bg 4780` on the host, and `--remote-url https://<host>.<tailnet>.ts.net`.
Tailscale Funnel publishes to the internet; NEXUS refuses requests that carry its mark unless you give `--remote-public`.

## Public internet

Not switched on by anything except `--remote-public`, and you also have to route it. Then your password and the pairing are
what stand between the internet and programs that run on your computer. Prefer a VPN.

NEXUS judges "public" only from the address a connection comes from, or the one a proxy reports. A router or proxy that hides
it cannot be seen through.

## Pairing a device

1. On the host, sign in and open **Security and sessions**, then **Pair a remote device**. Type your password.
2. A code is shown once. It works for ten minutes, once, and is thrown away after five wrong tries.
3. On the device, open the remote address, type the code, a name for the device and your password.

The device stays paired for 30 days, then pair it again. **Security and sessions** lists paired devices; **Remove** ends one
at once. Without a paired device a remote browser can load the page and nothing else: no record, no password attempt.

## Staying signed in

| | On the host | On a paired device |
|---|---|---|
| Ends after being unused for | 30 days | 7 days |
| Ends in any case after | no limit | 30 days |
| Restart of NEXUS or of the computer | stays signed in | stays signed in |

Signing out, **Sign out everywhere**, removing a device and changing the password end sessions. Accepting a result, rejecting an
assignment, exporting and the other irreversible actions still ask for the password each time.

**Recognising NEXUS.** A paired device keeps this installation's public key, taken over HTTPS when it first connected, and
sends its sign-in only sealed to it ([security.md](security.md#another-program-on-nexuss-port)). An address never replaces the key a browser keeps. If NEXUS's
data folder is replaced: close the NEXUS tabs on the device, clear the site's data in its browser, and pair again
([the order to follow](security.md#replacing-the-identity-a-browser-keeps)).

**What this means for the device you use.** The browser keeps the sign-in in its own storage, as the launch key, the session
and the pairing. Anyone who can use that browser is signed in until you remove the device. Lock your device. On the host, any
program running as your Windows user may be able to read a browser's storage; and a page loaded from whatever holds NEXUS's
port while NEXUS is stopped can read it ([security.md](security.md#another-program-on-nexuss-port)).

## When the connection drops

The work runs on the host; closing, refreshing or losing a browser does nothing to it. Only NEXUS's own answers count: a
gateway error, a proxy's page or another network's sign-in screen leaves you signed in, shows that the connection is lost, and is
asked again (up to every 15 seconds, at once when you come back). Then the whole record is read again. A button press whose
answer did not arrive is never sent again by the page: look, then press it again if needed. A decision about something that
has changed since the page showed it is refused.

If the gateway is already failing when you open or reload the address, the browser shows the gateway's error page, not
NEXUS. Reload it once the gateway answers.

## What NEXUS takes up again by itself

At start-up, and every half minute while running:

| What happened | What NEXUS does |
|---|---|
| A step's work had finished before NEXUS stopped | Uses it. No new call |
| NEXUS or the computer stopped before the provider was asked | Runs the step |
| The provider program could not be started | Tries again after 1, 2, 5, 10, 30 and 60 minutes, then leaves it to you |
| NEXUS stopped between two steps of work it was carrying on | Carries on to the next decision |

| A run may have been sent and no finished answer is kept (crash, lost internet, timeout, provider error) | **Waits for you**, and says why |

A retry keeps what you asked for: **Run** goes on to the next decision, **Run one step** stops after that step.

Work that was interrupted before you first started this version is left to you, whatever happened to it.

Stopping ends the request. After you pause or halt (one assignment, a project or everything), withdraw consent or revoke an approval, or remove a connection or change what it
runs (a new name alone does not count), or change what a role uses. Removing the
stop restarts nothing: you approve the resume or retry, or press Run.

Never by itself: after your pause or halt, for a rejected assignment, without consent, or past a limit.

**Limits of this.** NEXUS continues from its own checkpoint: the last completed step. It does not continue a provider's
half-finished session, and repeats no run that may have changed files or used your allowance. Losing the internet during a run
usually leaves that run uncertain, so it waits for you. Stand-in (simulated) agents are never resumed by themselves.

NEXUS does not start itself after a reboot: start it (or set up your own startup entry), and recovery happens then.
