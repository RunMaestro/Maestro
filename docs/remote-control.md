---
title: Remote Control
description: Control Maestro from your phone via the built-in web server and Cloudflare tunnels.
icon: tower-broadcast
---

Maestro includes a built-in web server for mobile remote control:

1. **Automatic Security** - Web server runs on a random port with an auto-generated security token (UUID) embedded in the URL
2. **QR Code Access** - Scan a QR code to connect instantly from your phone
3. **Live Sessions** - Sessions marked as "live" become accessible through the web interface (protected by the security token)
4. **Remote Tunneling** - Access Maestro from anywhere via Cloudflare tunnel (requires `cloudflared` CLI)

## Mobile Web Interface

The web interface is the full Maestro app, served by the desktop app to any browser on your network. On a laptop it is the desktop layout you already know. On a phone it switches to a **phone layout** built for one hand and a small screen:

- **Tabs**: the magnifier in the tab bar opens the tab list directly. Tap a tab to switch to it. Press and hold a tab for its actions, which open in a sheet you can scroll, swipe down, or close.
- **Panels**: the agent list and the Files / History / Auto Run panel open full screen. Swipe them back, use the panel's own close button, or pick an agent and the list gets out of the way.
- **Composer**: the message box folds away behind a slim handle at the bottom so the conversation gets the screen. Tap the handle, or swipe it up, to type. A dot on the handle means the agent is still working; a pencil means you left an unsent draft.
- **Modals**: swipe down from the top of the screen to close whatever is open, in addition to its close button.
- **Toolbars**: buttons show icons only. Press and hold a button for its label.

Everything else is the desktop app: the same agents, tabs, transcripts (including pasted screenshots), Auto Run, and settings, live-synced with the desktop window.

**Theme:** by default the web interface shows the theme picked in **Settings > Themes**, the same one the desktop window shows. To have a phone follow its own light or dark setting, turn on **Follow System Appearance** in **Settings > Themes**, then pick a light theme and a dark theme. Each browser resolves that setting against its own device, so a phone in dark mode and a laptop in light mode each show the matching theme.

## Local Access (Same Network)

1. Click the **OFFLINE** button in the Left Bar header to enable the web interface
2. The button changes to **LIVE** (pulsing) and a QR code overlay appears automatically
3. Scan the QR code or copy the secure URL to access from your phone on the same network

<Note>
The web interface uses your local IP address (e.g., `192.168.x.x`) for LAN accessibility. Both devices must be on the same network.
</Note>

## Network Exposure

Maestro always runs a small server so `maestro-cli` can talk to the app. While the button reads **OFFLINE**, that server listens on `127.0.0.1` only, so nothing on your network can reach it. Turning on **LIVE** restarts it on every interface (`0.0.0.0`) so your phone can connect, and turning **LIVE** off puts it back on `127.0.0.1` with a new token.

The server also refuses any browser request that comes from a page it did not serve. A web page that learns your Maestro URL cannot read from it or open its WebSocket.

<Warning>
The URL token is the only credential. Anyone who has the URL while **LIVE** is on has full control of Maestro, including its terminals. The LAN URL is plain HTTP, so share it only on a network you trust, and prefer the Cloudflare tunnel (HTTPS) on shared Wi-Fi.
</Warning>

## Remote Control (Outside Your Network)

To access Maestro from outside your local network (e.g., on mobile data or from another location):

1. Install cloudflared: `brew install cloudflared` (macOS) or [download for other platforms](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
2. Enable the web interface (**OFFLINE** → **LIVE**)
3. Toggle **Remote Control** in the Live overlay panel
4. A secure Cloudflare tunnel URL (e.g., `https://abc123.trycloudflare.com`) will be generated within ~30 seconds
5. Use the **Local/Remote** pill selector to switch between QR codes
6. The tunnel stays active as long as Maestro is running - no time limits, no Cloudflare account required
7. If **Remote Control** was on when Maestro quit, the tunnel starts again when Maestro brings **LIVE** back at launch (with **Turn on web interface at launch** in Settings, or a **Persistent Web Link**). Turning **LIVE** on by hand, or with `maestro-cli live on`, never starts the tunnel. The tunnel URL is new each time. This memory stays on the computer where you turned Remote Control on: a shared Storage Location does not carry it to another computer. Turning **Remote Control** or **LIVE** off first keeps it off.

<Tip>
The Remote tab automatically activates when the tunnel connects successfully.
</Tip>

You can also do all of this from a terminal: `maestro-cli live on --tunnel` starts the web interface and the tunnel, `maestro-cli live status` prints both URLs, and `maestro-cli live off` stops them. The LIVE panel follows whatever the CLI does. See [CLI: Web Interface and Remote Access](./cli#web-interface-and-remote-access).

## Persistent Web Link

By default, the LAN URL changes every time the server starts: new token, new random port. Turn on **Persistent Web Link** in the Live overlay panel to keep one URL you can bookmark:

- The token and the port stay the same across restarts and app updates.
- If **LIVE** was on when Maestro quit, it comes back on at launch. If you turned **LIVE** off first, it stays off.
- If another program took the port while Maestro was closed, Maestro starts on a new port and keeps that one from then on. The token does not change.
- The Cloudflare tunnel URL (`*.trycloudflare.com`) is still new each time the tunnel starts. Quick tunnels cannot keep a hostname. Bookmark the LAN URL, or put your own tunnel in front of a [custom port](#custom-port-configuration).

## Custom Port Configuration

By default, Maestro assigns a **random port** each time the web server starts. This is a security-by-obscurity measure - attackers can't easily guess which port to target.

However, if you need a **fixed port** (e.g., for firewall rules, reverse proxies, or persistent tunnel configurations), you can enable custom port mode:

1. Click the **LIVE** button to open the Live overlay panel
2. Toggle **Custom Port** to enable static port mode
3. Enter your desired port number (1-65535)
4. The server restarts automatically on the new port

**Use cases for custom ports:**

- Punching a hole through a firewall or NAT
- Configuring a reverse proxy (nginx, Caddy)
- Setting up persistent SSH tunnels
- Integration with home automation systems

<Warning>
**Security Trade-off**: Using a custom port removes one layer of security-by-obscurity. The randomized port and auto-generated auth token in the URL work together to protect access. With a custom port, you're relying solely on the auth token for security.

**Recommendations when using custom ports:**

- Use Cloudflare tunnel for remote access instead of exposing ports directly
- Ensure your network firewall is properly configured
- Consider additional authentication at the network level

</Warning>

## Requiring a Login

By default, anyone who has the URL is in: the token in the URL is the whole credential. When more than one person drives the same Maestro, or the URL travels further than you would like, turn on **Web Login**:

1. Open **Settings**, then **Extensions**, and enable the **Web Login** tile
2. On the same tile, add an account for each person: a username, an optional display name, and a password
3. The next time a browser opens the web interface it lands on a login page styled in your active theme. Each person signs in once per browser and stays signed in for 30 days

What login changes:

- **Attribution.** Every message sent from a signed-in browser is credited to that person: a pill on the History entry, a **sender** filter in the History panel, and a `user_name` column in the usage database. Turns typed at the desktop show no pill.
- **Sign out** is in the Left Bar hamburger menu on the web interface.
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

<Note>
A reverse proxy must forward the original `Host` header (nginx: `proxy_set_header Host $host;`, Caddy does this by default). Maestro refuses browser requests whose `Origin` does not match the `Host` they were sent to.
</Note>

## Connection Handling

The browser talks to the desktop app over a WebSocket. If the connection drops (the phone sleeps, you switch apps, the network changes), the page reconnects and then reloads itself so it picks up everything that happened while it was away; the desktop app is the single source of truth. Anything you typed during the gap but had not yet sent needs to be sent again.

## Screenshots

![Mobile chat](./screenshots/mobile-chat.png)
![Mobile groups](./screenshots/mobile-groups.png)
![Mobile history](./screenshots/mobile-history.png)

## Related

- [Configuration](/configuration) - General settings including web interface options
- [SSH Remote Execution](/ssh-remote-execution) - Running Maestro on remote servers
