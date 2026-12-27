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
6. The tunnel stays active as long as Maestro is running - no time limits, no Cloudflare account required. Maestro checks the tunnel every 20 seconds: it asks cloudflared how many Cloudflare edge connections it holds, and it resolves and requests the public URL. If the tunnel stays unreachable for a minute (zero connections, or the `*.trycloudflare.com` name no longer resolves) while this computer is online, Maestro restarts it and the [Stable Link](#a-stable-link-free-no-account) follows the new address. `maestro-cli live status` shows the result on its `Tunnel health` line.
7. If **Remote Control** was on when Maestro quit, the tunnel starts again when Maestro brings **LIVE** back at launch (with **Turn on web interface at launch** in Settings, or a **Persistent Web Link**). Turning **LIVE** on by hand, or with `maestro-cli live on`, never starts the tunnel. The tunnel URL is new each time, unless you turn on the [Stable Link](#a-stable-link-free-no-account) or use [your own domain](#a-fixed-remote-address-your-own-domain). This memory stays on the computer where you turned Remote Control on: a shared Storage Location does not carry it to another computer. Turning **Remote Control** or **LIVE** off first keeps it off.

<Tip>
The Remote tab automatically activates when the tunnel connects successfully.
</Tip>

You can also do all of this from a terminal: `maestro-cli live on --tunnel` starts the web interface and the tunnel, `maestro-cli live status` prints both URLs, and `maestro-cli live off` stops them. The LIVE panel follows whatever the CLI does. See [CLI: Web Interface and Remote Access](./cli#web-interface-and-remote-access).

## Persistent Web Link

By default, the LAN URL changes every time the server starts: new token, new random port. Turn on **Persistent Web Link** in the Live overlay panel to keep one URL you can bookmark:

- The token and the port stay the same across restarts and app updates.
- If **LIVE** was on when Maestro quit, it comes back on at launch. If you turned **LIVE** off first, it stays off.
- If another program took the port while Maestro was closed, Maestro starts on a new port and keeps that one from then on. The token does not change.
- The Cloudflare quick tunnel URL (`*.trycloudflare.com`) is still new each time the tunnel starts. Quick tunnels cannot keep a hostname. To keep one remote URL too, turn on the [Stable Link](#a-stable-link-free-no-account) or use [your own domain](#a-fixed-remote-address-your-own-domain).

## A Stable Link (Free, No Account)

The **Stable Link** gives this Maestro one remote address that survives restarts and updates, with no Cloudflare account and no domain. It is the easiest way to put Maestro on the Home Screen of an iPad or iPhone.

How it works: each time the quick tunnel connects, Maestro tells runmaestro.ai its new `*.trycloudflare.com` address. Your link, `https://runmaestro.ai/r/<id>#<token>`, opens a small page there that looks up the current address and forwards you to it. When Maestro is off, the page says so and waits for it to come back.

Each time the tunnel starts, Cloudflare needs a few minutes (two to eight when we measured it) to make the new address work. Until then the LIVE panel says the link is starting and the page shows Maestro as offline. Leave the page open: it goes to Maestro when the address works, or shows **Open Maestro** in a normal browser tab.

1. Turn on **LIVE** and **Remote Control**.
2. In the LIVE panel, turn on **Stable Link**. The **Remote** QR code and the copy button now give the stable link. This also turns on **Persistent Web Link**, which the link needs to survive a restart; it stays on while the Stable Link is on.
3. On the iPad or iPhone, scan the QR code (or open the link in Safari), then tap **Share** → **Add to Home Screen**. Add it from the runmaestro.ai page, not from the Maestro page it forwards to: the icon must point at the stable link.

**New link** in the LIVE panel replaces the link: the old one stops working at once. Turning **Stable Link** off makes runmaestro.ai forget the link.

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
Anyone who has the whole link can control your agents. Share it like a password. To cut off someone who has it, click **New link**. To also give the web interface a new token, turn **Stable Link** off, turn **Persistent Web Link** off, turn **LIVE** off and on, then turn **Stable Link** on again.
</Warning>

## A Fixed Remote Address (Your Own Domain)

A quick tunnel is free and needs no account, but Cloudflare gives it a new `*.trycloudflare.com` name every time it starts. To keep one remote URL (for a home-screen web app on a phone or tablet, or a bookmark), run your own Cloudflare tunnel on a domain you have in Cloudflare. Maestro then runs that tunnel instead of a quick one.

**With a dashboard tunnel (recommended):**

1. In the Cloudflare dashboard, open **Zero Trust** → **Networks** → **Tunnels** and create a tunnel (type **Cloudflared**). Copy its token (the long `eyJ...` value in the install command).
2. Turn on **LIVE** and **Persistent Web Link**. With Persistent Web Link, Maestro keeps the same port, and the tunnel forwards to that port.
3. In the LIVE panel, under **Remote Control**, click **Use your own domain**. Enter a hostname (for example `maestro.example.com`) and paste the token. Click **Save**.
4. The panel shows **Cloudflare service: `http://127.0.0.1:<port>`**. In the tunnel's **Public Hostname** tab, add your hostname with that service URL.
5. Turn on **Remote Control**. The remote URL is now `https://maestro.example.com/<token>`, and it stays the same across restarts and updates.

**With a locally managed tunnel:** run `cloudflared tunnel login`, `cloudflared tunnel create maestro`, and `cloudflared tunnel route dns maestro maestro.example.com`. Then enter the hostname and the tunnel name (`maestro`) instead of a token. Maestro tells the tunnel which port to use, so you do not need to update anything if the port changes.

From a terminal:

```bash
maestro-cli live tunnel-config --hostname maestro.example.com --token-file ~/maestro-tunnel.token
maestro-cli live tunnel-config --hostname maestro.example.com --name maestro
maestro-cli live tunnel-config            # show it (the token is never printed)
maestro-cli live tunnel-config --clear    # back to quick tunnels
```

<Note>
The tunnel setting stays on this computer only. A shared Storage Location does not copy it to another computer: the token is a secret, and two computers that run one tunnel would split its traffic between them. If you save a new setting while Remote Control is on, the tunnel restarts on it at once.
</Note>

<Warning>
Your hostname is public. Anyone who has the full URL, token included, can control your agents, the same as with a quick tunnel. To also require a sign-in, put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) in front of the hostname, or turn on [Requiring a Login](#requiring-a-login).
</Warning>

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

## Dev Servers Through the Tunnel

When an agent builds or runs a web application locally, Maestro can automatically set up a dev server and proxy it (HTTP and WebSockets/HMR) through the same web server and Cloudflare tunnel — no extra `cloudflared` process required.

- **Auto-detect & start:** Click **Start** under **Dev Servers** in the LIVE panel, or run `maestro-cli dev-server start --tunnel`. Maestro inspects the workspace (`.maestro/dev-server.json`, `package.json` for Vite/Next.js/Nuxt/Astro/SvelteKit/Remix/CRA/Angular, Python Django/FastAPI/Flask, Go, Rust, Rails, or static `index.html` served by a built-in loopback HTTP server), starts the server, and publishes its LAN and tunnel URLs.
- **Automatic port detection:** When a terminal or agent prints a `http://localhost:<port>` URL — or opens a Browser Tab to a local port — Maestro probes the port and automatically exposes it through the tunnel.
- **Remote Browser Tab preview:** Opening a `localhost:<port>` Browser Tab from the web interface on a phone or remote laptop renders the proxied dev server directly in an embedded preview instead of a dead `localhost` link.
- **Token isolation:** Proxied dev servers are served under a dedicated per-server preview token (`/<previewToken>/p/<id>/`), separate from Maestro's master control token, so scripts inside a previewed app cannot access Maestro's API or WebSocket bridge.

```bash
maestro-cli dev-server detect --agent <name>            # inspect detected dev command
maestro-cli dev-server start --agent <name> --tunnel    # auto-start + ensure tunnel
maestro-cli dev-server expose 3000 --tunnel             # expose an existing local port
maestro-cli dev-server list                             # list active dev servers & URLs
maestro-cli dev-server logs <id-or-port>                # view recent server output
maestro-cli dev-server stop <id-or-port>                # stop server or remove port
```

## Connection Handling

The browser talks to the desktop app over a WebSocket. If the connection drops (the phone sleeps, you switch apps, the network changes), the page reconnects and then reloads itself so it picks up everything that happened while it was away; the desktop app is the single source of truth. Anything you typed during the gap but had not yet sent needs to be sent again.

## Screenshots

![Mobile chat](./screenshots/mobile-chat.png)
![Mobile groups](./screenshots/mobile-groups.png)
![Mobile history](./screenshots/mobile-history.png)

## Related

- [Configuration](/configuration) - General settings including web interface options
- [SSH Remote Execution](/ssh-remote-execution) - Running Maestro on remote servers
