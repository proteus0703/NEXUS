# 8. Troubleshooting, security boundaries and limitations

[Contents](README.md) · Previous: [Remote access and mobile](07-remote-and-mobile.md)

## Troubleshooting

| What you see | What to do |
|---|---|
| A provider "was not found" | Install the vendor's native build, open a new terminal so the PATH is current, restart NEXUS or press **Look for providers**, or set the program location under **Providers** |
| "Ollama did not answer" | Start Ollama. With no models: `ollama pull <model>`, then **Look for providers** |
| "does not have your consent to run as it is now" | The connection changed or consent was taken back. Give it again |
| A role "was set to a scripted stand-in" | It was set up in an earlier version. Choose a provider connection for it |
| Codex: "a run would be paid from api-key" | Nothing was started. Sign in to Codex with your ChatGPT plan (`codex login`) |
| "would not go on until you do something" | Usually a usage limit, or you are signed out of the provider. Open the provider's own program |
| "a version this connection cannot simply take up" | A new major version, or an older one. Save the connection again and consent again |
| "used ... something you did not approve" | The run was ended. Look at the project for changes you did not expect |
| A request "timed out" | A provider's prompt was not answered in 45 seconds. Run the step again |
| NEXUS will not start a provider | Start NEXUS from an ordinary terminal, not an administrator one |
| "Correction limit reached" after the Architect rejected the delivery instructions | Allow one more correction, or reject the assignment ([limits](06-limits-stopping-recovery.md#execution-limits)) |
| A step says Blocked or Waiting and does not start | [When a step cannot start](06-limits-stopping-recovery.md#when-a-step-cannot-start) |
| An assignment is Blocked or waiting at a limit | Raise or remove the limit ([limits](06-limits-stopping-recovery.md#execution-limits)), or [end the assignment](06-limits-stopping-recovery.md#ending-an-assignment-you-will-not-finish). One that an earlier version ended as **Failed** may be [reopened](06-limits-stopping-recovery.md#an-assignment-that-a-limit-ended-earlier) |

More in [troubleshooting.md](../troubleshooting.md).

## The desktop icon

| What you see | What to do |
|---|---|
| "Port ... is already used by another program" | Close that program, or `npm run desktop:install -- --port 5123` (your other start options are kept; a new port means [signing in again](01-getting-started.md#the-terminal-command)) |
| "No owner password has been chosen yet" | Choose it once from a terminal: [the first time](01-getting-started.md#the-first-time) |
| "could not be verified as the NEXUS of this folder" | A NEXUS started by an earlier version: stop it with Ctrl+C in its terminal, or end it. Otherwise another program is using the icon's channel: end it, or restart Windows |
| "could not take its turn" | Another click is still being served; wait, then try again. If it repeats, restart Windows |
| "already running from this folder and does not answer the icon" | A NEXUS was started from a terminal by an earlier version, or is busy. Use the address it printed, or stop it there with Ctrl+C and open the icon again |
| "Node.js is no longer where it was" or "folder is incomplete or was moved" | Run `npm run desktop:install` again in the folder NEXUS is in now |
| "the start options of the earlier installation cannot be read" | `npm run desktop:install -- --reset`, with the options you want |
| "NEXUS launcher: not started" | NEXUS's own Node.js is missing or differs: [install.md](../install.md) |
| "The workspace did not start" | The message gives NEXUS's reason and what to do; see [troubleshooting.md](../troubleshooting.md) |
| "was not ready in time" | Wait a minute and open the icon again. If it then says NEXUS does not answer and you have no terminal for it, another program may hold the icon's channel: [what to do](../security.md#the-desktop-icon) |
| The page says it needs the access key | Your browser is not signed in. Stop NEXUS, run the [terminal command](01-getting-started.md#the-terminal-command) (the icon's port and options), copy the printed address into your browser and sign in; then the icon works again |
| "could not be shown to be your NEXUS" | Do not reload or type your password. If NEXUS is stopped, start it: the page carries on by itself. If it is running and the warning stays, stop it, run the [terminal command](01-getting-started.md#the-terminal-command) and open the address it prints |
| "does not yet hold your NEXUS's identity" | Once, after updating NEXUS: run the [terminal command](01-getting-started.md#the-terminal-command) (stop NEXUS first) and copy the whole printed address into your browser |
| "names a different NEXUS from the one this browser keeps" | If you did not reinstall or move NEXUS, do not use that address again. If you did: [close its tabs, clear the site's data, then open the printed address](../security.md#replacing-the-identity-a-browser-keeps) |
| A page at NEXUS's address looks wrong, or appeared while NEXUS was stopped | Do not type your password: [what to do](../security.md#plain-http-on-this-computer-what-remains) |
| "NEXUS was restarted while this was being done" | Nothing was sent again. Look at where things stand and repeat the action if you still want it |
| Nothing happens | Another click is still being served. If no page and no message come within a few minutes, look in `var\desktop\desktop.log` |

## Security boundaries

- **Standard Mode is not isolation.** A vendor's program acts as your Windows account. NEXUS does not confine what it reads,
  writes, runs or sends, and its network access is not restricted. Use a project folder that holds nothing you would mind it
  reading or changing.
- NEXUS holds no provider credential and passes no API key.
- The desktop icon keeps no password or key. See [what it opens up](../security.md#the-desktop-icon).
- **Codex's read-only sandbox allows reading your whole disk**, unrelated personal files included
  ([what is known](../providers.md#what-is-known-about-codexs-sandbox)).
- Records are not tamper-proof against anyone who can change NEXUS's files.
- Delivered applications and their instructions are a model's work. NEXUS runs none of the commands; read them before you do.
- **Open application** opens a page a model wrote, in your own browser.
- See [security.md](../security.md) and [privacy.md](../privacy.md).

## Known limitations and what is not there

- Windows 11 x64 only has been tested.
- Providers other than Claude Code, Codex and Ollama are not implemented.
- Blueprint documents cannot be asked for on demand.
- Local models cannot run commands in a folder of your own.
- Messages typed to a running role are not delivered.
- Ollama as Architect or Implementer has not been run live.
- **Open application** and **Open project folder** have not been tried on a real desktop.
- Automated tests drive the interface in Chrome for Testing only, without a window. The owner has also used it on their own
  desktop. No real phone, second browser or screen reader is recorded as tried.
- A dialog is moved and sized with a mouse, pen or finger, not with the keyboard.
- With the browser window at its smallest, the first password form has to be scrolled to reach its button.
- NEXUS does not start itself after a reboot.
