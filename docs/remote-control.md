---
title: Remote Control
description: Attach Maestro Lite or a browser to an existing Maestro host over Tailscale, LAN, SSH or authenticated HTTPS.
icon: tower-broadcast
---

Maestro's built-in web server supports its browser interface and Maestro Lite:

1. **Automatic Security** - Web server runs on a random port with an auto-generated security token (UUID) embedded in the URL
2. **QR Code Access** - Scan a QR code to connect instantly from your phone
3. **Live Sessions** - Sessions marked as "live" become accessible through the web interface (protected by the security token)
4. **Remote Tunneling** - Access Maestro from anywhere via Cloudflare tunnel (requires `cloudflared` CLI)

## Maestro Lite

Lite is an attachment client for an existing full Maestro, not a theme or a
separate agent installation. It shows the host's agents, AI chats, History, files,
terminals, and running work. The host supplies the interface and executes the
work; Lite does not initialize a local agent detector, process manager, chat
database, automation engine, or host server.

### Prepare the host

1. Start ordinary Maestro on the machine with your workspaces and agent CLIs.
2. Click the radio icon at the top of the Left Bar, turn the web interface on, then copy its URL.
3. Enable **Custom Port** and retain the current link if you want a saved Lite
   profile to keep working after a host restart. Otherwise update the profile
   when the port or URL token changes.
4. For direct HTTPS, enable **Web Login** and create an account on the host.
   Turn on [HTTPS](#https-on-your-network) and trust its certificate on the client,
   or put the web server behind an HTTPS reverse proxy or the Remote Control tunnel.
   The certificate must be valid for the hostname you enter.
5. Keep the full host and its owning desktop window running. Lite does not start
   the host, install agents, or turn Maestro into a headless daemon.

Provider logins and agent configuration belong on the host. An agent's existing
SSH execution configuration still applies: its downstream SSH connection starts
from the Maestro host, not from Lite.

### Launch Lite

Launch the installed Maestro executable with `--lite`. From a built checkout:

```bash
npm run build
npm run start:lite
```

The regular launch still opens full Maestro. For a separate client profile:

```bash
npm run start:lite -- --lite-user-data /absolute/path/to/lite-data
```

The explicit directory is the final Lite data directory, not a host workspace.
The default is the normal Maestro configuration directory's `Lite` subdirectory.
Connection preferences, cookies and client view state are separate from full
Maestro's local chats. Protect this directory: saved connection profiles contain
the host's access URL. SSH private keys remain in their original files; Lite does
not store SSH or Web Login passwords. Use a secure OS keyring for Chromium's
persistent cookie storage where available.

### Connect over SSH

1. Open **Saved connections and manual sign-in**, choose **Add a connection**, name it, and select **SSH tunnel**.
2. Enter the host's complete Remote Control URL, including its token. For a
   server on the SSH machine, use its loopback address and configured port.
3. Enter the SSH hostname or an existing SSH config alias. Use **Use SSH config
   host alias** for aliases; leave the user/key unset to use SSH config or your
   SSH agent. The port setting preserves a config alias's default.
4. Verify a new SSH host key with your normal SSH client first, then save and
   connect. Lite uses strict host-key checking and binds its forward only to
   local loopback. It does not collect an SSH password.
5. If Web Login is enabled, sign in using the host's login page.

The application URL token is still required through SSH. SSH keys remain on the
client. Closing or disconnecting Lite closes its tunnel, not accepted host work.

### Connect over HTTPS

Open **Saved connections and manual sign-in**, choose **Add a connection**, select
**HTTPS link**, enter the complete HTTPS Remote Control URL, and sign in with a host
Web Login account. Arbitrary direct HTTP and HTTPS hosts without Web Login are rejected.
Do not bypass certificate errors or expose the raw HTTP server to the public internet.

Lite pins the authenticated host's persistent instance identity. A changed
identity is an error, not permission to reuse the previous host's cookies or
drafts. Verify the replacement out of band before using **Forget host identity and
sign in again**. That action does not bypass TLS or SSH trust.

### Controls and CLI

The **Connection** menu, top bar and **Commands** palette share the same actions:

| Action              | Windows/Linux              | macOS                      | CLI                            |
| ------------------- | -------------------------- | -------------------------- | ------------------------------ |
| Connections         | Ctrl+Shift+L               | Cmd+Shift+L                | `maestro-cli lite connections` |
| Connection commands | Ctrl+Shift+P               | Cmd+Shift+P                | `maestro-cli lite commands`    |
| Reconnect           | Ctrl+Shift+R               | Cmd+Shift+R                | `maestro-cli lite reconnect`   |
| Disconnect          | Top bar or Connection menu | Top bar or Connection menu | `maestro-cli lite disconnect`  |
| Close Lite          | Ctrl+W                     | Cmd+W                      | `maestro-cli lite close --yes` |

Escape dismisses the command palette, cancels the current edit, or goes back in
the guided connection flow. When a host view is available it can return there;
otherwise it returns to the computer list without quitting Lite. Use **Close Lite**
to quit. Closing Lite never requests that the host or its agents stop.

```bash
maestro-cli lite status --user-data /absolute/path/to/lite-data
maestro-cli lite profile list --user-data /absolute/path/to/lite-data
maestro-cli lite connect PROFILE_ID --user-data /absolute/path/to/lite-data
```

The CLI talks to the running Lite instance through authenticated local IPC,
not through the remote host. It uses the same profile and connection actions as
the UI. `--user-data` selects the same final directory as `--lite-user-data`.
See the [CLI reference](/cli-reference) for profile save/read/remove and identity
reset commands. Profile output may contain the access token in a URL; do not
publish it.

### Execution and lifetime

| Operation or state                                     | Location                                            |
| ------------------------------------------------------ | --------------------------------------------------- |
| Agent CLIs, provider authentication, chats and History | Host                                                |
| Terminal processes, workspace files, Git and Auto Run  | Host                                                |
| Browser pages and host-local previews                  | Host; Lite receives rendered frames and sends input |
| SSH credentials and connection profiles                | Client                                              |
| Navigation and unsent drafts                           | Client, separated by host/connection identity       |

Workspace pickers browse the host filesystem. Uploading a local attachment and
downloading a host file are explicit transfers, not workspace synchronization.
A localhost preview is opened by the host's browser, not by a local Lite webview.
Host administration, account management and native application updates remain
host-only; remote operator access is not multi-tenant isolation.

Local desktop browser tabs keep their native webview, including rich-text and
image paste. When Lite attaches to a mounted tab, it captures that same page
without reloading it or changing the host viewport. Tabs first opened remotely
without a mounted native guest use a shared offscreen page.

On a touch screen, drag to scroll a streamed page and tap to click. The keyboard
opens on a tap, not on a drag. A page shown in a differently shaped desktop tab
keeps its shape, with empty space around it. You can also
[pick elements from a streamed page](/browser-design-mode#in-the-web-interface).

Native tabs follow the desktop browser keep-alive setting. If the host unloads
one (including when switching agents), a connected remote view reopens its saved
URL offscreen; unsaved forms, page history and other in-page state do not survive
that unload. Offscreen pages remain alive while remotely retained.

Remote frame failures retry automatically; closing the view cancels retries and
queued input. Streamed views support plain-text paste from the client's clipboard;
large pastes are sent in order without truncation. They do not transfer rich
clipboard content or images from the host.
Restarting discovery does not disconnect an existing session; an actual network
identity change still invalidates it. If a saved SSH forwarding port is occupied,
Lite chooses another loopback port without disturbing the existing listener.

Temporary network errors or HTTP 502/503/504 from a health check do not discard
the current host view or its unsent draft. Connection status follows the actual
WebSocket; expired or revoked credentials and incompatible host identities still
fail closed. Turning off host access closes its connections; the disconnected
view may retain a draft, but cannot execute work.

If Lite cannot confirm the host's active-process state before a new AI send, it
keeps the message and attachments as an unsent draft and reports **Message not
submitted**. It does not create a client-only execution-queue entry or
automatically send that draft after recovery. Reconnect, review host state, and
explicitly send again. Messages already accepted by the host keep their existing
queue and acknowledgement rules; ambiguous submissions are never replayed.

A session whose owning window cannot answer bootstrap falls back to its saved
metadata without hiding other sessions. Agent errors remain visible on remote
clients; retries, History writes and other execution effects remain host-owned.
Bootstrap reads only live browser/terminal inventory, not full conversations.
Opening a conversation reads its canonical host transcript privately, without
broadcasting the full response again to every connected client.

New-agent creation flushes session changes immediately rather than waiting for
other agents to stop streaming. If a save is already running, the creation flush
runs immediately after it rather than being discarded. The owning host window
constructs thinking and output rows; Lite mirrors those rows with the same
identities instead of parsing process output a second time.

OMP answer text is separate from reasoning: only reasoning deltas enter the
thinking panel. History loading removes Maestro's OMP prompt-file transport
wrapper before matching imported messages to live rows, so backfilling a live
conversation does not prepend its existing greeting again. These changes prevent
new duplicates; they do not rewrite copies already saved in a transcript.
On Windows, OMP prompts use UTF-8 file attachments instead of the command line;
the temporary attachment is removed when the turn exits or fails to start.

Tool activity is recorded independently of thinking mode. To display recorded
tool badges and their input/output, enable **Settings → Conversations → Show tool calls
in responses**. Turning it off hides the rows without deleting them.

Accepted agents, queues, terminals and automation stay on the host when a client
disconnects. Keep the host window alive, including when backgrounded or minimized.
Quitting the host or closing its owning windows ends availability. A host restart
requires current state to be loaded again; reconnecting does not resubmit a task.
If the first agent read races host startup, use the visible **Retry** control.
The failed read leaves saved agents untouched and keeps persistence disabled
until loading succeeds. An uncertain submission must be checked on the host
before it is submitted again.
A received save rejection is reported without permanently blocking later saves.
A save with a lost acknowledgement blocks further saves until the client finishes
in-place authoritative recovery; the rejected or uncertain write is never
automatically resent.

A failed process start does not create a running capture. Host administration
settings, including Encore feature controls, remain unavailable to browser/Lite
clients; Encore controls through maestro-cli require its CLI-secret-authenticated
connection.

Lite is a runtime mode in the existing Electron distribution. It is not a separate
small installer and has no offline execution fallback.

### Discovery-first Lite over Tailscale, LAN, or Cloudflare Tunnel

The primary flow is **enable access → discover or share invitation → select → pair once by
code and host approval → connected**. There is no Maestro account, username or
password, and no Tailscale Serve route, certificate provisioning or administrator
step. Choose **Tailscale** for its encrypted private network, **Local network
(LAN)** when both computers share a trusted private network, or **Cloudflare Tunnel (HTTPS)**
to connect from anywhere over `cloudflared` using an expiring invitation and QR code.
Maestro's paired-device credential supplies application authorization across all three modes.
To write your own client, see the [Device Pairing Protocol](/device-pairing-protocol).

The normal control server stays loopback-only unless LAN access is enabled separately.
Lite opens its consented private listener on the selected LAN or assigned Tailscale interface; sharing
TCP port 56036 with a loopback-only backend does not require broadening that backend's
bind address. For **Cloudflare Tunnel (HTTPS)**, **Remote Desktop Access** can start the local `cloudflared`
quick tunnel directly, generate the invitation and QR code in one step, and keep access active after
you close the dialog for as long as the tunnel remains running (revoking automatically if the
tunnel stops, its URL changes, or you turn off Cloudflare access in **Manage access**).

#### Enable the host once

1. Keep full Maestro running on the host computer. Open
   **Remote Control → Remote Desktop Access (Pair)**.
2. Choose **Tailscale**, **Local network (LAN)**, or **Cloudflare Tunnel (HTTPS)**. For LAN, select the local network
   interface. For Cloudflare Tunnel, start the tunnel if it is off (or install `cloudflared`). Read and select the access consent box, then turn on access.
   LAN does not require Tailscale. For Tailscale, the app checks the existing local daemon and assigned
   interface; it does not run `tailscale up`, configure Serve, change firewall/ACL
   rules or request a certificate.
3. If Tailscale is unavailable, **Open Tailscale** opens the installed provider app
   or official download page. Complete provider/OS steps yourself, then use
   **Check again**. An unavailable provider leaves access closed.
4. On the client computer, [launch the installed Maestro in Lite mode](#launch-lite) with
   `Maestro --lite`. Choose **Find over Tailscale** or **Find on local network** to
   match the host's connection type (or paste an invitation for Cloudflare Tunnel), then select the host.
   The client opens directly to this step; saved connections and diagnostics are not shown alongside it.
5. The desktop shows **“LAPTOP-NAME wants to connect to this computer”** with
   **Decline** and **Show code**, even when setup is closed. **Show code** opens the
   code step for that request. **Decline** rejects it without showing a code.
6. Enter the large six-digit code in Lite. After verification, review the device
   and its access on the desktop, then choose **Pair device and allow control**. Showing a code does
   not grant access. No login or manually entered URL is needed.

Both computers show the same four-step flow: choose the computer, review the request,
enter the code, then allow access. The host waits for the other computer once access
is enabled. Only the active request is shown; **Next request** selects another waiting
request without approving it. Completion offers **Done**.

**Manage access** is a separate host screen for paired devices, turning access off,
HTTPS options and updates. In Lite, **Can't find your computer?** opens help with
separate saved/manual connections, invitation and diagnostic screens. **Back** or
Escape leaves a secondary screen; **Cancel** ends the current pairing attempt.
Status refreshes preserve code entry and keyboard focus.

LAN uses private IPv4 addresses (`10.x.x.x`, `172.16.x.x`-`172.31.x.x`, or
`192.168.x.x`) on the same subnet. The host advertises through multicast DNS on
UDP 5353 and accepts connections on TCP 56036. Both computers must be allowed to
communicate on that network; guest Wi-Fi isolation or blocked multicast can prevent
discovery. LAN traffic is plain HTTP and is not encrypted. Use it only on a network
you trust; choose Tailscale, HTTPS or SSH when you need transport encryption.
Only one direct connection type can be enabled at a time. To switch, turn off
the current access mode in **Manage access**, then choose the other type.

**Requested access is full operator access:** chats, agents, terminals and
read/write files. Approve only devices trusted with that access. A discovery result
or Tailscale membership is not permission to control Maestro. The code expires
after ten minutes and has bounded attempts; final host confirmation remains required.
The requesting computer's OS hostname is supplied by its Lite main process; it is
an identification hint, not proof of identity. Only one incoming prompt appears at
a time. Cancelled, expired, replaced or shutdown requests dismiss their prompt, and
a late **Show code** action cannot approve a newer request. Showing the code is not a device
grant; final host approval after the code proof remains separate.

#### Direct transport and discovery

Direct mode uses the fixed **TCP port 56036** on an assigned Tailscale IPv4 address.
When Maestro's existing backend already uses that port, its existing listener is
reused. Otherwise a private listener bound only to the Tailscale address reuses the
same production HTTP/WebSocket routes. The normal backend port and existing web
configuration are not rewritten.

The application prefix is **/.well-known/maestro/**; its **connect/** subtree carries
desktop/assets, API, files/media, Concerto and WebSockets. Direct requests require
both the selected destination socket and an eligible source: a current Tailscale
peer for Tailscale, or a private address on the selected interface's subnet for LAN.
Forwarded headers or a forged Host header cannot substitute for those checks.

These paths answer only while Remote Desktop Access is on, and only over the connection
type you turned on. At any other time they redirect to https://runmaestro.ai, like every
request without the security token.
Application access additionally requires a valid, non-revoked device credential.

Lite checks up to 32 eligible online peers from its existing Tailscale network map,
not an address range or an advertising directory. It checks only the fixed Maestro
port and manifest path. The local daemon's node identity, not remote manifest text, is
bound to the remembered device credential. A changed node or host identity refuses
credential reuse and requires explicit verification/new pairing.

Direct HTTP accepts only the fixed Maestro port at an eligible Tailscale or private
LAN IPv4 address. Tailscale verifies the current local daemon/interface/peer; LAN
requires an existing local interface on the destination's subnet. Both bind outgoing
sockets to that interface. A bounded,
authenticated loopback adapter gives the native browser a secure localhost context
and forwards only this host's application subtree over the selected private socket.
It is not a general proxy; foreign origins, sibling paths and redirects outside the
selected host are rejected. Credentials stay in the main process and scoped request
headers, never page JavaScript, discovery metadata, URLs, clipboard or logs.

Existing HTTPS/SSH transports keep their original verification and authorization
rules. HTTPS certificate checks are not disabled. Optional named Services, LAN
advertising and Internet/Cloudflare invitations remain secondary compatibility
paths, not prerequisites for direct Tailscale. Cloudflare Access challenges still
fail closed; no Access bypass or automatic named-tunnel provisioning is claimed.

#### Pairing, persistence and revocation

Setup revision **6**, protocol **maestro-device-pairing/1**, scope **host.control**
use OPAQUE code proof plus explicit host-local confirmation. Older builds require a
matched update; prior grants are not silently moved to a different transport/origin.

The host stores only credential verifiers and public device metadata in
`lite-paired-devices.json`. Lite stores its secret in `lite-device-credentials.json`
using Electron's OS-backed `safeStorage`; unavailable or plaintext OS protection
fails closed. Tailscale credentials also bind the authenticated Tailscale node identity.
LAN credentials bind the host identity and exact LAN origin; changing the host address
requires pairing at the new origin.
The existing optional Web Login plugin/account policy is unchanged and is not used
for device pairing.

The host's `lite-tailnet-access.json` stores application consent bound to this
Maestro instance, Tailscale device/network and address. Closing setup does not stop
access. Restart restores consent only after read-only daemon/interface validation;
it does not recreate routes or silently switch networks. Periodic checks close
access during an outage and recover only the originally consented network. A changed
node/network requires explicit review rather than overwriting unrelated settings.
If host shutdown cancels **Turn on access** while its consent write is pending,
shutdown waits for the prior consent to be restored before completing. A cancelled
enable cannot turn access on at the next launch; previously completed consent
still survives normal host shutdown.

LAN consent is stored separately in `lite-lan-access.json`, bound to the Maestro
instance and selected interface's name, address and netmask. Closing setup or
restarting the host preserves consent. Access closes if that interface changes
and resumes only when the original binding is available. Disable LAN access and
review the new interface before switching networks.

On the host, open **Manage access**. **Turn off Tailscale access** or **Turn off LAN access** closes the application
path/private listener without changing Tailscale or erasing paired devices. Choose
**Remove**, then **Remove device** under **Paired devices** to remove authorization
persistently and close HTTP/WebSocket access. Client
**Forget pairing** removes its protected local copy; remove access on the host to deny a lost device.
Normal disconnect and host restart retain pairing. Requests that expire or are
cancelled before completion do not create a remembered grant.

**Full Maestro and its owning renderer must run on an awake, connected machine.**
This is not a headless daemon or wake service and does not change OS startup settings.
The existing Tailscale policy and host firewall must permit the direct connection;
Maestro does not silently relax either. No Serve/UAC configuration is involved.

#### Verification

The direct transport has focused boundary/authentication coverage, real loopback
HTTP/WebSocket relay tests, and native source/packaged UI/IPC scenarios. Run the
native scenarios with `npm run build:main`, `npm run build:preload`, then
`npm run test:lite-native`.

The native runs mock the external Tailscale socket/daemon and OS credential
provider but use actual browser HTTP/WebSocket traffic through the production
relay and routes. They do not substitute for testing two real computers, their
network policy and the client's operating-system credential store.

See [Pairing, persistence and revocation](#pairing-persistence-and-revocation)
for the authorization contract. The verification boundaries are described above.

## Mobile Web Interface

The web interface is the full Maestro app, served by the desktop app to any browser on your network. On a laptop it is the desktop layout you already know. On a phone it switches to a **phone layout** built for one hand and a small screen:

- **Tabs**: the magnifier in the tab bar opens the tab list directly. Tap a tab to switch to it. Press and hold a tab for its actions, which open in a sheet you can scroll, swipe down, or close.
- **Panels**: the agent list and the Files / History / Auto Run panel open full screen. Swipe them back, use the panel's own close button, or pick an agent and the list gets out of the way.
- **Composer**: the message box folds away behind a slim handle at the bottom so the conversation gets the screen. Tap the handle, or swipe it up, to type. A dot on the handle means the agent is still working; a pencil means you left an unsent draft.
- **Modals**: swipe down from the top of the screen to close whatever is open, in addition to its close button.
- **Toolbars**: buttons show icons only. Press and hold a button for its label.

Everything else is the desktop app: the same agents, tabs, transcripts (including pasted screenshots), Auto Run, and settings, live-synced with the desktop window.

**Models:** the whole **Settings -> Models** tab works from a browser. Downloads, endpoints, the model server, System One (all but its keys), model sources, tiers and every housekeeping task (tab naming, AI command mode, PR drafts, tab cleanup, semantic search, dictation) run on the computer running Maestro, whichever screen you press the button on. A long download or model call is not cut off by the browser connection. See [Local Models](./local-models#models).

**Links and files:** with **Use system browser for links** on (**Settings -> Environment -> Default Browser**, off by default), a link opens in a new tab of your own browser; otherwise it opens in a Maestro browser tab, which the computer running Maestro loads and your browser displays. A link to a `localhost` preview on that computer always opens in a Maestro browser tab, because your device cannot reach that address. With no agent selected it says "Select an agent to open a host preview", and a tab that cannot be created says "Could not create host browser tab". Folder and save pickers browse the files of the computer running Maestro, not your device's. Copy and paste use your device's clipboard.

**Browser tab title:** when agents are waiting for your input, the browser tab title shows how many, for example `(2) Maestro`. The count covers every agent, in every desktop window, so a background tab tells you when to come back.

**Theme:** by default the web interface shows the theme picked in **Settings > Themes**, the same one the desktop window shows. To have a phone follow its own light or dark setting, turn on **Follow System Appearance** in **Settings > Themes**, then pick a light theme and a dark theme. Each browser resolves that setting against its own device, so a phone in dark mode and a laptop in light mode each show the matching theme.

### What stays in the desktop app

A few things act on the computer running Maestro itself, or manage its secrets, so they work only in the desktop app. In the web interface they are missing or say so:

| Feature                                                                                             | In the web interface                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A Cappella** setup (switching it on, API keys, voice Preview, wake word training, paired devices) | Desktop app only. Voice **sessions**, with all their controls, and the model and voice pickers work in the browser: the microphone button uses your device's microphone and speaker while the session runs on the computer running Maestro. Needs HTTPS (Remote Control) and a direct network path for the audio. See [Voice in the web interface](./voice-mode#voice-in-the-web-interface). |
| **System Log Viewer**                                                                               | Not available. Read the logs in the desktop app.                                                                                                                                                                                                                                                                                                                                             |
| **Cue bundle import and export**                                                                    | Not available. Import and export bundles in the desktop app.                                                                                                                                                                                                                                                                                                                                 |
| **API keys** (System One engine keys, agent credentials)                                            | System One shows where the key in force comes from but has no field to paste one; set it in the desktop app or with `pbpaste \| maestro-cli s1 key set` on the computer running Maestro. Agent credentials and environment variables are never sent to the browser. The rest of System One (the engine, **Test**, budgets, the ledger) works in the browser.                                 |
| **Models -> Sources**: the model server key, VoiceStudio **Check connection**                       | The key shows masked and **Copy** is refused; read it in the desktop app or with `maestro-cli models server key` on that computer. **Check connection** fails. Everything else works, and **Detect local servers** and **Test** run on the computer running Maestro. See [Sources in the web interface](./local-models#sources-in-the-web-interface).                                        |
| **Reveal in Finder**, **Open in Finder**                                                            | Not shown: there is no Finder on your device to show the host's folder in.                                                                                                                                                                                                                                                                                                                   |
| **Open in Default App**                                                                             | Shown as **Download to This Client**: it downloads the file to your device and says `Downloaded "<name>" to this client`. A file that would open in another app asks `Download "<name>" to this client?` first. If the download fails, a **Download failed** toast says why.                                                                                                                 |
| **Dictation**                                                                                       | Records on your device's microphone. Needs HTTPS (Remote Control) or localhost on the computer running Maestro; over a plain `http://` address the microphone stays dimmed and says why.                                                                                                                                                                                                     |
| **Spoken notices**                                                                                  | The setting and its **Test** button work, but the line plays on the computer running Maestro, not on your device. A browser tab in front does not count as Maestro being focused.                                                                                                                                                                                                            |
| **Plugin install and permissions**, **DataviewJS trust**, **Computer History**                      | Desktop app only.                                                                                                                                                                                                                                                                                                                                                                            |
| **Quit, updates, windows, the web server and Remote Control switches**                              | Desktop app only. Turning the web server off from a browser would disconnect that browser.                                                                                                                                                                                                                                                                                                   |
| **Encore Features** (switching any Plugins tile on or off)                                          | Desktop app only. Switch them in **Settings -> Plugins** on the desktop, or with `maestro-cli encore enable <feature>` / `maestro-cli encore disable <feature>` on the computer running Maestro.                                                                                                                                                                                             |
| **Quick Chat**                                                                                      | Not available: it is a window of the desktop app. Its menu item and command palette entry are hidden, and a request to open it from a browser says "Quick Chat is only available in the desktop app".                                                                                                                                                                                        |

## Local Access (Same Network)

1. Open **Remote Control**: click the radio icon at the top of the Left Bar, press `Opt+Cmd+Shift+W` (`Alt+Ctrl+Shift+W` on Windows and Linux), or pick it from the hamburger menu or Quick Actions (`Cmd+K`)
2. Turn on the **On/Off** switch in the header. The icon turns green and the QR code appears
3. Scan the QR code or copy the secure URL to access from your phone on the same network

To have the web interface on every time Maestro starts, turn on **Turn on web interface at launch** in **Settings -> General -> Web Interface** (off by default; turning it on also starts the web interface now). From a terminal: `maestro-cli live on` now, and `maestro-cli settings set webInterfaceAutoStart true` for every launch. A browser cannot change this setting.

<Note>
The web interface uses your local IP address (e.g., `192.168.x.x`) for LAN accessibility. Both devices must be on the same network.
</Note>

## HTTPS on Your Network

Some apps and browser features refuse to connect over plain HTTP. Maestro can serve the web interface over HTTPS too, with a certificate it signs itself.

1. Click the radio icon at the top of the Left Bar to open **Remote Control**.
2. Turn on **HTTPS**. The Local URL and QR code change to the `https://` address.
3. Change the port under the switch if `8443` is taken. If the port is in use, Maestro says so and the HTTP address keeps working.

From a script: `maestro-cli live https on` (add `--port 9443` to choose a port), `maestro-cli live https off`, and `maestro-cli live https` to see the address and the certificate.

HTTPS is off by default and is set on each computer separately. It runs beside the HTTP address, so turning it on or off disconnects nobody from HTTP. The access token in the URL, [login](#requiring-a-login) and network rules are the same on both.

### The certificate warning

No public authority vouches for a self-signed certificate, so a browser warns you the first time. You can continue past the warning, or trust the certificate on that device:

1. In **Remote Control**, click **Copy certificate link** and open the link on the device. It downloads `maestro.crt`.
2. Compare its SHA-256 fingerprint with the one `maestro-cli live https` prints.
3. Trust it:
   - **macOS**: open the file, add it to Keychain Access, then set it to **Always Trust**.
   - **iPhone and iPad**: install the profile in **Settings > General > VPN & Device Management**, then turn it on in **Settings > General > About > Certificate Trust Settings**.
   - **Windows**: open the file and install it in **Trusted Root Certification Authorities**.
   - **Android**: install it as a CA certificate in the security settings. Some apps ignore certificates you add.

The certificate is limited to this computer's own names and addresses, so trusting it does not let anyone pose as another site. It lasts about two years. Maestro makes a new one, which you must accept again, when it is about to expire or when this computer gets an address the certificate does not have. The private key stays in Maestro's data folder on this computer.

## Dev Sites in a Browser Tab

A browser tab in the web interface normally shows a stream: pictures of the page as the computer running Maestro sees it. A tab on a dev server of that computer (`http://localhost:5173`, for example) can show the page itself instead. The text is real text, scrolling and typing are local, and hot reload works. Use the `localhost` address in the tab: a dev site opened by the computer's network address is streamed.

Maestro picks the live page for you when it can. The **Live / Stream** switch in the tab's toolbar changes it.

| How you opened the web interface                                    | Dev site                                                          |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| The `http://` address, on your network or over a VPN                | Live                                                              |
| Maestro's own `https://` address, with its certificate trusted      | Live                                                              |
| Remote Control, a stable link, or another HTTPS proxy               | Stream, until you choose **Live** (see below)                     |
| Any way, for a site that is not on the computer itself              | Stream, with no switch                                            |
| Any way, for an agent on another machine whose tabs load from there | Stream                                                            |
| Any way, in an incognito tab                                        | Stream, because a live page would keep its logins in your browser |

Maestro tells you above the page why it streams a dev site. A page that is not on the computer itself, which includes a dev site opened by its network address, is streamed without a message.

**Live over a tunnel.** Remote Control and a stable link carry Maestro's own port only, so a live page needs an address of its own. When you choose **Live** there, Maestro opens a second Cloudflare quick tunnel for that one dev site. It never does this by itself, and it says so above the page.

- The address is public, but only the browser that opened the tab gets in. Everyone else gets an error page with nothing of your site. Like the rest of Remote Control, the traffic passes through Cloudflare.
- It usually takes about ten seconds. Cloudflare can take several minutes, and the stream stays up meanwhile. After ten minutes Maestro gives up and says so.
- It closes when you choose **Stream** in the last live tab of that site, or when Maestro's web interface stops. A tab that your browser keep-alive setting holds in the background stays live. When Maestro unloads the tab, or your phone sleeps, it keeps the address for five minutes so the page comes back at once. Nobody can use it during that time.
- Each new address is a new site to your browser, so the dev site starts without its earlier login and storage.
- The browser must keep cookies for a page inside another page. Safari does from version 26.2. In an older browser the tab streams, and Maestro says why.
- Cloudflare's quick tunnels do not carry server-sent events. Hot reload over a WebSocket, which Vite uses, works.
- A link that opens a new window does not work there.
- In Safari 27, scripts on the page cannot read or set cookies there. Cookies that the dev server sets, such as a login, work.
- This needs `cloudflared` on the computer, which Remote Control uses too. Cloudflare limits how many new addresses it gives out. After many in a short time, wait a few minutes.

**What to expect from a live page**

- It is a second copy of the page, in your browser. It has its own login and storage. Agents and Design Mode use the copy on the computer, so Design Mode switches the tab to Stream.
- It runs on another address than `localhost`. A login that goes through another site, or an API that accepts only `localhost`, can fail. A link or redirect to another site opens in the stream.
- It reaches one port. If the page calls another port on `localhost`, Maestro names the address it could not reach. Use the stream for that page, or let the dev server forward those calls.
- Over `http://`, browsers turn off features that `localhost` has, such as service workers. Use [HTTPS](#https-on-your-network) for those.
- **Back** and **Forward** in the tab's toolbar need a browser with the Navigation API. In an older one they stay off; the browser's own Back button works.
- The page cannot use the camera, microphone or location, and cannot read the clipboard by itself. Pasting works.

**How it is kept apart.** Maestro serves the live page from a separate port that opens with the first live tab and closes with the last one. Over a tunnel, that port accepts connections from the computer itself only, and the tunnel has an address of its own. Only the browser that opened the tab gets in, and only while it is connected and [signed in](#requiring-a-login). The page cannot read Maestro's address token, login or data. A firewall on the computer may ask about the new port; if it is blocked, the tab streams.

## Network Exposure

Maestro always runs a small server so `maestro-cli` can talk to the app. While the web interface is off (a gray icon), that server listens on `127.0.0.1` only, so nothing on your network can reach it. Turning it on restarts it on every interface (`0.0.0.0`) so your phone can connect, and turning it off puts it back on `127.0.0.1` with a new token.

The server also refuses any browser request that comes from a page it did not serve. A web page that learns your Maestro URL cannot read from it or open its WebSocket.

<Warning>
The URL token is the only credential. Anyone who has the URL while the web interface is on has full control of Maestro, including its terminals. The LAN URL is plain HTTP unless you turn on [HTTPS](#https-on-your-network), so share it only on a network you trust, and prefer HTTPS or the Cloudflare tunnel on shared Wi-Fi.
</Warning>

## Remote Control (Outside Your Network)

To access Maestro from outside your local network (e.g., on mobile data or from another location):

1. Install cloudflared: `brew install cloudflared` (macOS) or [download for other platforms](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
2. Click the radio icon at the top of the Left Bar and turn the web interface on
3. Turn on **Cloudflare Tunnel**
4. A secure Cloudflare tunnel URL (e.g., `https://abc123.trycloudflare.com`) will be generated within ~30 seconds
5. Use the **Local / Remote** switch above the QR code to choose which address it shows
6. The tunnel stays active as long as Maestro is running - no time limits, no Cloudflare account required. Maestro checks the tunnel every 20 seconds: it asks cloudflared how many Cloudflare edge connections it holds, and it resolves and requests the public URL. If the tunnel stays unreachable for a minute (zero connections, or the `*.trycloudflare.com` name no longer resolves) while this computer is online, Maestro restarts it and the [Stable Link](#a-stable-link-free-no-account) follows the new address. `maestro-cli live status` shows the result on its `Tunnel health` line.
7. If **Cloudflare Tunnel** was on when Maestro quit, it starts again when Maestro brings the web interface back at launch (with **Turn on web interface at launch** in Settings, or a **Persistent Web Link**). Turning the web interface on by hand, or with `maestro-cli live on`, never starts the tunnel. The tunnel URL is new each time, unless you turn on the [Stable Link](#a-stable-link-free-no-account) or use [your own domain](#a-fixed-remote-address-your-own-domain). This memory stays on the computer where you turned the tunnel on: a shared Storage Location does not carry it to another computer. Turning the tunnel or the web interface off first keeps it off.

<Tip>
The switch moves to **Remote** by itself when the tunnel connects.
</Tip>

You can also do all of this from a terminal: `maestro-cli live on --tunnel` starts the web interface and the tunnel, `maestro-cli live tunnel on` or `maestro-cli live tunnel off` starts or stops only the tunnel (it needs the web interface on), `maestro-cli live status` prints both URLs, and `maestro-cli live off` stops them. The Remote Control window follows whatever the CLI does, and `maestro-cli open remote-control` opens it. See [CLI: Live Mode](./cli#live-mode-live).

## Persistent Web Link

By default, the LAN URL changes every time the server starts: new token, new random port. Turn on **Persistent Web Link** in **Remote Control** to keep one URL you can bookmark:

- The token and the port stay the same across restarts and app updates.
- If the web interface was on when Maestro quit, it comes back on at launch. If you turned it off first, it stays off.
- If another program took the port while Maestro was closed, Maestro starts on a new port and keeps that one from then on. The token does not change.
- The Cloudflare quick tunnel URL (`*.trycloudflare.com`) is still new each time the tunnel starts. Quick tunnels cannot keep a hostname. To keep one remote URL too, turn on the [Stable Link](#a-stable-link-free-no-account) or use [your own domain](#a-fixed-remote-address-your-own-domain).

## A Stable Link (Free, No Account)

The **Stable Link** gives this Maestro one remote address that survives restarts and updates, with no Cloudflare account and no domain. It is the easiest way to put Maestro on the Home Screen of an iPad or iPhone.

How it works: each time the quick tunnel connects, Maestro tells runmaestro.ai its new `*.trycloudflare.com` address. Your link, `https://runmaestro.ai/r/<id>#<token>`, opens a small page there that looks up the current address and forwards you to it. When Maestro is off, the page says so and waits for it to come back.

Each time the tunnel starts, Cloudflare needs a few minutes (two to eight when we measured it) to make the new address work. Until then **Remote Control** says the link is starting and the page shows Maestro as offline. Leave the page open: it goes to Maestro when the address works, or shows **Open Maestro** in a normal browser tab.

1. Open **Remote Control** and turn on the web interface and **Cloudflare Tunnel**.
2. Set **Address** to **Stable Link**. The **Remote** QR code and the **Copy** button now give the stable link. This also turns on **Persistent Web Link**, which the link needs to survive a restart; it stays on while the Stable Link is on.
3. On the iPad or iPhone, scan the QR code (or open the link in Safari), then tap **Share** → **Add to Home Screen**. Add it from the runmaestro.ai page, not from the Maestro page it forwards to: the icon must point at the stable link.

**New link** replaces the link: the old one stops working at once. Setting **Address** back to **Temporary** makes runmaestro.ai forget the link. It cannot be brought back, so Maestro asks first.

From a terminal:

```bash
maestro-cli live stable-link on       # turn it on and print the link
maestro-cli live stable-link          # show it, and where runmaestro.ai forwards
maestro-cli live stable-link rotate   # new link; the old one stops working
maestro-cli live stable-link off      # runmaestro.ai forgets it
```

<Note>
runmaestro.ai stores only the tunnel address, a hash of a write key that only this computer holds, and the time of the last update. The access token travels after the `#` in the link, and browsers never send that part to a server, so runmaestro.ai never sees it. The link and its write key stay on this computer: a shared Storage Location does not copy them, so each computer gets its own link.
</Note>

<Warning>
Anyone who has the whole link can control your agents. Share it like a password. **New link** alone does not cut off someone who already opened the old one. For that, use [Disconnect Everyone](#if-someone-has-your-link).
</Warning>

## A Fixed Remote Address (Your Own Domain)

A quick tunnel is free and needs no account, but Cloudflare gives it a new `*.trycloudflare.com` name every time it starts. To keep one remote URL (for a home-screen web app on a phone or tablet, or a bookmark), run your own Cloudflare tunnel on a domain you have in Cloudflare. Maestro then runs that tunnel instead of a quick one.

**With a dashboard tunnel (recommended):**

1. In the Cloudflare dashboard, open **Zero Trust** → **Networks** → **Tunnels** and create a tunnel (type **Cloudflared**). Copy its token (the long `eyJ...` value in the install command).
2. In **Remote Control**, turn on the web interface and **Persistent Web Link**. With Persistent Web Link, Maestro keeps the same port, and the tunnel forwards to that port.
3. Set **Address** to **Your Domain**. Enter a hostname (for example `maestro.example.com`) and paste the token. Click **Save**.
4. Maestro shows **Cloudflare service: `http://127.0.0.1:<port>`**. In the tunnel's **Public Hostname** tab, add your hostname with that service URL.
5. Turn on **Cloudflare Tunnel**. The remote URL is now `https://maestro.example.com/<token>`, and it stays the same across restarts and updates.

Choosing another **Address** makes Maestro forget the hostname and the token, so it asks first.

**With a locally managed tunnel:** run `cloudflared tunnel login`, `cloudflared tunnel create maestro`, and `cloudflared tunnel route dns maestro maestro.example.com`. Then enter the hostname and the tunnel name (`maestro`) instead of a token. Maestro tells the tunnel which port to use, so you do not need to update anything if the port changes.

From a terminal:

```bash
maestro-cli live tunnel-config --hostname maestro.example.com --token-file ~/maestro-tunnel.token
maestro-cli live tunnel-config --hostname maestro.example.com --name maestro
maestro-cli live tunnel-config            # show it (the token is never printed)
maestro-cli live tunnel-config --clear    # back to quick tunnels
```

<Note>
The tunnel setting stays on this computer only. A shared Storage Location does not copy it to another computer: the token is a secret, and two computers that run one tunnel would split its traffic between them. If you save a new setting while the tunnel is on, it restarts on it at once.
</Note>

<Warning>
Your hostname is public. Anyone who has the full URL, token included, can control your agents, the same as with a quick tunnel. To also require a sign-in, put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) in front of the hostname, or turn on [Requiring a Login](#requiring-a-login).
</Warning>

## Custom Port Configuration

By default, Maestro assigns a **random port** each time the web server starts. The URL token and optional Web Login provide authentication; an unpredictable port is not a substitute for access control.

However, if you need a **fixed port** (e.g., for firewall rules, reverse proxies, or persistent tunnel configurations), you can enable custom port mode:

1. Click the radio icon at the top of the Left Bar to open **Remote Control**
2. Turn on **Custom Port**
3. Enter your port number (1024-65535)
4. The server restarts automatically on the new port

**Use cases for custom ports:**

- Punching a hole through a firewall or NAT
- Configuring a reverse proxy (nginx, Caddy)
- Setting up persistent SSH tunnels
- Integration with home automation systems

<Warning>
**Security:** A fixed port does not remove authentication requirements. Keep the URL token private, use Web Login for direct HTTPS, and restrict network access. Prefer managed SSH or HTTPS through a trusted reverse proxy or Remote Control tunnel rather than exposing the raw HTTP server.

</Warning>

## Requiring a Login

By default, anyone who has the URL is in: the token in the URL is the whole credential. When more than one person drives the same Maestro, or the URL travels further than you would like, turn on **Web Login**:

1. Open **Settings**, then **Plugins**, and enable the **Web Login** tile (or run `maestro-cli encore enable webLogin` on the computer running Maestro)
2. On the same tile, add an account for each person: a username, an optional display name, and a password
3. The next time a browser opens the web interface it lands on a login page styled in your active theme. Each person signs in once per browser and stays signed in for 30 days

What login changes:

- **Attribution.** Every message sent from a signed-in browser is credited to that person: a pill on the History entry, a **sender** filter in the History panel, and a `user_name` column in the usage database. Turns typed at the desktop show no pill.
- **Sign out** is at the foot of the Left Bar hamburger menu on the web interface.
- **Focus stays yours.** With several people connected, each browser keeps its own active agent and tab. Switching agents at the desktop or on another phone never moves your view. Streams, thinking indicators and History updates still arrive everywhere.

What login does not change:

- The URL token is still required. Login is a second factor on top of it, not a replacement.
- `maestro-cli` on the Maestro machine is never asked to log in. Every browser is, including one opened on the Maestro machine itself.
- There are no roles. Every account is an equal operator; the desktop is the administrator. A browser can never add, remove, or reset an account.

<Warning>
On your own network the web interface is served over plain HTTP, so a password typed on the LAN travels in the clear. Use the Remote Control tunnel, which is HTTPS end to end, or a network you trust. Enabling Web Login with no accounts locks every browser out until you add one.
</Warning>

<Note>
A reverse proxy must forward the original `Host` header (nginx: `proxy_set_header Host $host;`, Caddy does this by default). Maestro refuses browser requests whose `Origin` does not match the `Host` they were sent to.
</Note>

## If Someone Has Your Link

Use this when a device is lost or stolen, or the link went to the wrong person. In **Remote Control** on the computer that runs Maestro, click **Disconnect Everyone**, or run:

```bash
maestro-cli live disconnect-all
```

Maestro does this at once:

- It replaces the access token. Every old link, including a Stable Link and a Home Screen icon, stops working.
- It drops every open connection to the web interface.
- It ends every [Web Login](#requiring-a-login) session.
- It revokes every voice device paired through [A Cappella](./voice-mode). A browser that used voice has its own credential, so the new token alone would not be enough.

The web interface and Remote Control then start again with a new link, if they were on. Your own devices need that link too, and voice devices must pair again. Maestro Lite computers keep their pairing, because each one was approved on this computer with a code. Remove those under **Remote Desktop Access**.

You can do this while you are away: ask one of your agents to run the command. You then need someone at the computer, or `maestro-cli live status` over SSH, to get the new link.

<Warning>
This stops further access. It does not undo what was done before it. The web interface can run commands as you, so after a theft also check what your agents and terminals ran, and replace any keys on that computer. Agents and terminals that are running keep running. To make a stolen link useless without a password, turn on [Web Login](#requiring-a-login), and change the password of an account that was signed in on the lost device.
</Warning>

## Connection Handling

The browser talks to the host over a WebSocket. It reconnects with bounded event replay when possible and reconciles current host state after a host restart or replay gap. Opening handshakes have deadlines, stale sockets are replaced on wake or network restoration, and sustained outages use capped jittered backoff. Authoritative reconciliation is bounded and retried without remounting the active workflow. Commands are never automatically resent merely because the connection dropped. If a submission's acknowledgement is lost, its outcome is shown as uncertain: check the host's chat, running work and History before deciding whether to submit again.

Native Lite also supervises its transport and renderer. SSH exits, temporary connection failures and renderer crashes trigger automatic recovery. Reconnected SSH tunnels and paired relays reuse their validated loopback port so unsent drafts and navigation retain the same client origin. Lite remembers the last manual or paired LAN/Tailscale connection and restores it after launch; direct hosts are rediscovered and their instance, peer and credential bindings verified again. Explicit Disconnect, forgotten pairing, revoked credentials, changed identity, incompatibility and trust failures stop automatic recovery. A manual URL whose endpoint or token changed still requires updated connection details. Unsent drafts and navigation remain client-local. Native Lite does not register the browser PWA's offline service worker; the ordinary browser/PWA path is unchanged.

## Screenshots

![Mobile chat](./screenshots/mobile-chat.png)
![Mobile groups](./screenshots/mobile-groups.png)
![Mobile history](./screenshots/mobile-history.png)

## Related

- [Configuration](/configuration) - the General tab, with **Turn on web interface at launch**, and the Environment tab, with **Use system browser for links**
- [Encore Features](/encore-features) - Web Login, and switching features on and off, which only the desktop app and `maestro-cli encore` can do
- [CLI: Live Mode](/cli#live-mode-live) - `maestro-cli live status`, `live on`, `live off` and `live tunnel`
- [SSH Remote Execution](/ssh-remote-execution) - Running Maestro on remote servers
- [Voice Mode](/voice-mode) - A Cappella voice; in the browser, your device is its microphone and speaker ([Voice in the web interface](/voice-mode#voice-in-the-web-interface))
- [Local Models](/local-models#models) - the Models settings tab, which works in the browser and downloads to the computer running Maestro
- [Semantic search](/local-models#semantic-search) - the **Semantic** toggles and the **Semantic index** card, which work in the browser; the index and the model stay on the computer running Maestro
- [Dictation](/local-models#dictation) - speech into any text box, which works in the browser over HTTPS
- [Chatting with a document](/general-usage#chatting-with-a-document) - the file preview's chat panel, which works in the browser; [talking to a document](/voice-mode#talking-to-a-document) is A Cappella and works in the browser like any voice session
- [System One](/local-models#system-one) - the engine, its **Test**, agent budgets and the **Decision ledger**, which work in the browser; engine keys are set only on the computer running Maestro
- [Model source](/local-models#model-source), [Tiers](/local-models#tiers) and [Auto](/local-models#model-routing-and-auto) - the model behind an agent, its tier targets and the model router, which work in the browser; the model source **Test** and the router run on the computer running Maestro, and turn pills are hidden on a phone screen
- [Spoken notices](/local-models#spoken-notices) - a line spoken when an agent finishes, which plays on the computer running Maestro
- [Gateway](/local-models#gateway) and [the Maestro proxy](/local-models#the-maestro-proxy) - per-agent gateway URLs, proxy modes and the usage card, which work in the browser; the proxy listens on the loopback address of the computer running Maestro
- [Sources in the web interface](/local-models#sources-in-the-web-interface) - endpoints, the model server and VoiceStudio from a browser, where the model server key stays on the host
