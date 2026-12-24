# 7. Remote access and mobile

[Contents](README.md) · Previous: [Limits, stopping and recovery](06-limits-stopping-recovery.md) · Next: [Troubleshooting](08-troubleshooting.md)

## Remote access

By default NEXUS answers on this computer only. Another device can reach it only if you start NEXUS with `--remote-url`, over
HTTPS, and pair that device. NEXUS installs nothing and changes no firewall or router. Read
[remote-access.md](../remote-access.md) before you switch it on: it has the two setups and the proxy contract.

![Security and sessions, with remote access on](images/security-sessions.png)

1. Who is **signed in**.
2. **Paired devices**.
3. **Pair a remote device**.
4. **Recent security events**.

Under **Settings → Security and sessions**, **Pair a remote device** shows a code that works once, for ten minutes.

![A pairing code](images/pairing.png)

1. The code.
2. **Close**. It is not shown again.

On the device, open the remote address, type the code, a name for the device and your password. The device stays paired for
30 days; **Remove** ends it at once. (The address and code in these pictures are invented and reach nothing.)

Work, provider programs and folders stay on the computer NEXUS runs on. **Browse** shows that computer's folders. The
**Open application** and **Open project folder** buttons are not offered on a remote device.

## On a phone-sized screen

The pictures below were taken at 390 × 844 in desktop Chrome's phone emulation, not on a real phone.

| Decide | Delivery |
|---|---|
| ![A decision on a narrow screen](images/mobile-decision.png) | ![Delivery on a narrow screen](images/mobile-delivery.png) |
| 1. **Accept**. 2. The **Control** tab. 3. **Emergency halt all**. | 1. **Open application**. 2. **Open project folder** (shown here because the browser was on the host). |

| Halted | Navigation |
|---|---|
| ![A halt on a narrow screen](images/mobile-halted.png) | ![The navigation drawer](images/mobile-navigation.png) |
| 1. The halt banner. 2. **Clear halt**. The menu button, top left, opens the navigation. | 1. **New project**. 2. Projects. 3. **Approvals**. |

![Approvals on a narrow screen](images/mobile-approvals.png)

1. **Open decision**.
