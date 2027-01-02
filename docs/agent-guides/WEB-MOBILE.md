<!-- Rewritten 2026-07-03 for Phase 06 (legacy mobile retirement). Reflects the web-desktop bundle as the sole browser interface. -->

# Web & Mobile Interface

Architecture, hooks, and patterns for reaching Maestro from a browser (desktop, tablet, or phone) over the local network.

---

## Overview

There is **one browser interface**: the **web-desktop bundle**. It is the same `src/renderer` React tree that Electron loads, recompiled for the browser. It talks to the Electron main process over a WebSocket bridge that mimics Electron IPC, so `window.maestro.*` calls work unchanged in the browser. Phones and tablets get the desktop UI with touch/mobile affordances layered on top (see [Touch, Keyboard & Voice](#touch-keyboard--voice-hooks)).

```text
Desktop App (Electron)
├── Main Process
│   └── Web Server (Fastify + @fastify/websocket)   src/main/web-server/WebServer.ts
│       ├── HTML/assets: /$TOKEN, /$TOKEN/desktop     -> dist/web-desktop bundle
│       ├── REST API:    /$TOKEN/api/*
│       ├── WebSocket:   /$TOKEN/ws                    (IPC bridge)
│       └── PWA:         /$TOKEN/manifest.json, /$TOKEN/sw.js, /$TOKEN/icons/
└── Browser client = the web-desktop bundle
    └── src/renderer compiled for the browser; window.maestro.* -> bridge.invoke over WS
```

The server stack is Fastify with plugins: `@fastify/cors`, `@fastify/websocket`, `@fastify/rate-limit`, `@fastify/static`. See `src/main/web-server/WebServer.ts`.

<!-- doc-refs-ignore -->

> There is no longer a separate mobile React app. The legacy `src/web/mobile/` bundle was retired in Phase 06; its portable hooks were hoisted into `src/renderer`. See the [historical appendix](#appendix-legacy-mobile-retirement-historical) at the end of this guide.

---

## The Web-Desktop Bundle

### Directory Structure

```text
src/web-desktop/
├── index.html          # HTML template + inline boot-error surface (__maestroShowBootError)
├── bootstrap.ts        # Entry point (see below)
├── electron-shim.ts    # Aliased for `electron`: contextBridge -> window.maestro,
│                       #   ipcRenderer.invoke -> bridge.invoke over WS
└── sentry-shim.ts      # Aliased for `@sentry/electron` and `@sentry/electron/renderer`
```

Built by `vite.config.web-desktop.mts` into `dist/web-desktop/`. Scripts: `npm run dev:web-desktop`, `npm run build:web-desktop`.

### Boot Sequence (`bootstrap.ts`)

`src/web-desktop/bootstrap.ts` is the browser entry point:

1. Polyfills the few Node/Electron globals the renderer probes at import time (`process.env`, `process.versions.electron`, `process.platform`, `global`).
2. Sets `document.documentElement.dataset.runtime = 'web-desktop'` before first paint, so CSS can gate phone-only rules with `html[data-runtime='web-desktop']`. The native Electron app never sets this, so those rules stay inert there.
3. Imports the real preload (`src/main/preload/index`), which calls `contextBridge.exposeInMainWorld` - under the shim that populates `window.maestro`.
4. Mounts the real renderer (`src/renderer/main`).
5. Registers the PWA service worker via `registerServiceWorker()` from `src/web/utils/serviceWorker.ts`.

On failure it renders through the shared `index.html` error surface (`__maestroShowBootError`), which includes a same-network hint.

### The IPC Bridge

The shim opts into `?bridgeChunks=1` on initial and reconnect sockets.
`services/socket-send.ts` sends large packets as complete `bridge.chunk`
envelopes (`data`, UTF-16 `offset`/`total`, `final`), with at most 256 KiB of
unacknowledged envelope data in flight. Native WebSocket continuation frames only produce a browser
message event after the whole packet arrives, so a progressing large transcript
otherwise looks dead to the heartbeat. Cumulative `bridge.chunkAck` offsets must
advance to a sent chunk boundary; duplicates, gaps within a chunk and future offsets
do not grant credit. The ACK deadline tracks the oldest remaining unacknowledged
chunk's original send time and retires a stalled connection after 30 seconds.
Partial progress does not renew that age. The bounded window avoids a round trip
per chunk while preserving the existing browser read deadline. Small IPC
replies and pongs can pass between chunks, while events retain their sequence and
order. The shim validates and reassembles the packet before applying its sequence,
and drops partial assembly on disconnect. Existing browsers and CLI clients retain
their native framing. Submitted mutations are never replayed.

The web-desktop build aliases `electron` to `src/web-desktop/electron-shim.ts` in the Vite config. The renderer's preload factories run unchanged under the alias:

- `contextBridge.exposeInMainWorld('maestro', ...)` writes to `window.maestro` in the browser.
- `ipcRenderer.invoke(channel, ...args)` becomes a `bridge.invoke` WebSocket frame to `/$TOKEN/ws`, resolved by the main process and returned over the same socket.
- Main -> renderer push events reach browser clients through `safeSend` (`src/main/utils/safe-send.ts`), which fans each event out to the desktop `webContents` AND to the bridge via `broadcastBridgeEvent`. (One deliberate exception is documented in [Deferred: web-server/callbacks/\*.ts](#deferred-web-servercallbacksts).)
- Every broadcast frame carries a `seq`, and `BroadcastService` keeps the most recent ones. The `connected` frame carries the counter at connect time (`bridgeSeq`), which is where a fresh client's `lastSeq` starts. When the socket drops, the shim reconnects with `?since=<lastSeq>&epoch=<serverRun>` and applies retained events in place. When the gap cannot be replayed, it reconciles authoritative host state without reloading or remounting the UI; submissions wait for the snapshot and queued events to finish applying.
- Local audio/video: `fs:readFile` returns a `maestro-media://` stream URL that only the Electron protocol handler can serve. `resolveMediaStreamSrc()` (`src/renderer/utils/mediaStreamSrc.ts`) maps it in web-desktop onto `/<token>/media/stream/<mediaToken>/<hex>`, which `MediaRoutes` (`src/main/web-server/routes/mediaRoutes.ts`) hands to the SAME range-aware handler, so a browser plays and scrubs the file instead of showing "Cannot Play This File". Same shape as `resolveConcertoHtmlSrc()` for Concerto iframes.
- Clipboard: never call `navigator.clipboard` directly from renderer code. It is undefined over plain HTTP (a plain LAN address), which is how web-desktop is usually reached, so the bare call throws before it copies. Route every copy through `safeClipboardWrite()` in `src/renderer/utils/clipboard.ts`, which owns the browser-vs-host decision and the insecure-context fallback.

This is why the renderer's own Zustand stores, IPC service wrappers, and components all work in the browser with no web-specific fork.

### Desktop-only by decision

The bridge serves only the channels listed in `src/main/web-server/handlers/bridgeDenyList.ts`; everything else is refused with `Channel "x" is not available over the web interface`. Most refusals are deliberate. These are the ones a browser user can reach and that stay refused on purpose, decided 2026-11-11. Do not allowlist them to make a banner go away; hide or relabel the control instead. The user-facing list is in `docs/remote-control.md` ("What stays in the desktop app").

| Gap                          | Channels                                                                                                                              | Why                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Cappella voice             | `acappella:*`, `models:*`, `runtimes:*`                                                                                               | The session, floor and microphone belong to the desktop. A browser microphone holding the floor would need its own design (the paired-phone path is the precedent).                                         |
| System Log Viewer            | `logger:getLogs`, `logger:clearLogs`, `logger:getMaxLogBuffer`                                                                        | Logs can carry sensitive detail.                                                                                                                                                                            |
| Cue bundle import and export | `cueBundle:*`                                                                                                                         | Built on host file dialogs.                                                                                                                                                                                 |
| Credentials                  | `localModels:server:key`, `localModels:systemOne:setKey` / `clearKey`, `agents:setCustomEnvVars`                                      | Keys are managed on the host only. Surfaces show where a key comes from, never a paste field (see `SystemOneEngineCard`).                                                                                   |
| Host shell                   | `shell:openPath`, `shell:showItemInFolder`                                                                                            | They act on the host's desktop. Route through `services/hostShell.ts`: a file downloads to the browser, reveal and folder opens are not drawn. `shell:openExternal` is answered in the browser by the shim. |
| Host microphone dictation    | `localModels:dictation:start` / `stop`                                                                                                | A browser records on its own microphone and sends the clip to `localModels:dictation:transcribe` (`services/browserDictation.ts`).                                                                          |
| Admin and lifecycle          | `plugins:*` consent and install, `dataview:js*` trust, `computerHistory:*`, `live:*`, `tunnel:*`, `updates:*`, `windows:*`, `power:*` | Security administration, privacy, or the host's own lifecycle.                                                                                                                                              |

A refused channel that the browser still calls is a bug in the CALLER, not the allowlist: it either draws a control that should be hidden (`isWebDesktop()`), or a read that should be classified read-only in `electron-shim.ts` so a failure does not raise a submission banner.

For renderer outage handling, reuse `BridgeTransportError`, `isExpectedBridgeError()`,
`isBridgeTransportReady()`, and `WEB_BRIDGE_STATE_EVENT` from
`src/shared/bridgeError.ts`. Recovery preserves pending session intent through
`rebasePendingSessionChanges()` in
`src/renderer/hooks/utils/useDebouncedPersistence.ts`. Read **Bridge transport
errors and readiness** and **Rebasing unsaved session changes during recovery** in
[CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md) before extending either path.

### Maestro Lite

`src/main/bootstrap.ts` selects `--lite` before importing the full main process.
The connection picker and managed SSH tunnel live in `src/main/lite/`; the remote
view loads this same host-served web-desktop bundle with sandboxing, context
isolation, no Node integration, and no privileged local preload. Lite does not
initialize local agents, process management, chat stores, automation, or a host
server. See [Remote Control](../remote-control.md) for startup and connection setup.

The authenticated `/$TOKEN/api/lite/handshake` reports persistent host identity,
protocol and workflow-qualification compatibility, owner-renderer readiness, and
capabilities checked against the live bridge method/event inventory and policy.
Representative read probes use the real dispatcher with the authenticated
caller's identity and a three-second deadline; handshake checks never execute
mutations. Missing operations or denied/invalid reads make that workflow
unavailable rather than advertising partial readiness.
SSH forwards only through client loopback and preserves host-key checks; direct
HTTPS requires Web Login and valid TLS. Profiles pin host identity and isolate
cookies, navigation, and drafts by connection/host. Disconnecting Lite never
stops accepted host work; the full host and its owning renderer must stay alive.

The guided device-pairing flow also offers Tailscale or LAN. `src/main/lite/lan.ts`
owns private IPv4 origin validation and same-subnet interface binding; reuse it
for direct LAN routes. `pairing/direct-lan.ts` owns persisted host consent and
multicast discovery on the selected interface. Both direct modes use the existing
paired-device admission and localhost relay, with no privileged preload in remote
content. LAN traffic is unencrypted and requires a trusted local network.

Browser tabs use one canonical page in `src/main/browser/browser-pages.ts`.
Native and remote views are presentations of that page, not independent guests.
Empty offscreen startup paints are not usable frames. Disconnect releases the
remote input/capture lease without destroying the page; actual owner-window
destruction ends its workload. Live bootstrap includes incognito tabs without
persisting their browsing state to disk.

**Live dev sites.** `WebBrowserTabView` shows a dev site on the host as a real page
(`LiveSiteView`, an iframe) and streams everything else (`RemoteBrowserTabView`).
`useLiveSite` chooses. The client still loads no workload URL itself: it loads the
proxy in `src/main/live-site/`, which listens on a port of its own. Keep these rules:

- **Never serve a dev page from the web server's origin**, under any path. A page there
  could read the URL token, call the API and open the WebSocket. Another port is another
  origin, and `originPolicy.ts` refuses its requests.
- **Cookies ignore the port.** The proxy drops every `maestro_*` cookie in both directions
  and removes `Clear-Site-Data`. Name any new cookie of ours `maestro_...`.
- **The host decides what opens.** The client names a tab, never an address. The host reads
  the tab's URL, and the name must resolve to loopback. The checked addresses are pinned.
- **A tab of an agent on another machine is never live.** With a browser tunnel its
  `localhost` is that machine, and the proxy reaches only the host. The host refuses it
  (`isOnOtherMachine`).
- **A page can move its own tab.** Only the first site of a tab goes live by itself; for any
  other local address the user chooses Live.
- **The web server refuses `x-maestro-live-site`**, so the proxy cannot show Maestro itself.
- **A public address needs the user's click.** Behind a tunnel or a proxy, the client asks
  for one only after the user chose Live (`publicAddressFor` names that site, and the host
  opens it for no other). `public-address.ts` starts a quick tunnel to a loopback-only
  listener. It is never restarted: a new tunnel is a new address.
- **Another tunnel is another site, not only another origin.** `trycloudflare.com` is on the
  Public Suffix List, so every cookie in that frame must be
  `SameSite=None; Secure; Partitioned` (`CROSS_SITE_COOKIE`), the dev site's own included.
  `/ready` checks that the browser kept the access cookie. Keep `cdn-cache-control: no-store`
  there, or Cloudflare could serve a script to someone without the cookie.
- **Trust nothing the page posts.** Read it with `parseLiveSiteMessage()`, and do not give
  the iframe more sandbox flags or permissions: a microphone grant to Maestro would be the
  page's too.

`RemoteBrowserTabView` draws the page as frames and sends input back through one
serial queue per lease, which frames, input and scripts share. A script that does
not answer stops the picture, so Design Mode does not run the Space watch over the
relay and does not probe while the main document loads (`frame.page.loading`).
`frame.page` also carries the frame pixels per page CSS pixel, which crops and
finger scrolling need, and the count of finished loads. A host that does not send
it gets no Design Mode. The Design Mode layer sits beside the input surface, not
inside it, or its keys would reach the page.

A frame's `width` and `height` are the space that input, crops and Design Mode count
in; the picture in `dataUrl` can hold more pixels. An offscreen page is always
painted at `MAX_BROWSER_FRAME_PIXEL_RATIO`, because Electron fixes the ratio when it
creates the window, and `browser-pages.ts` scales each picture down to the
`devicePixelRatio` the view sent. A view that sends none gets one light pixel per CSS
pixel, which is what an older client and the agent screenshots use. While large paints
follow each other the picture is light, and the sharp one follows when they stop. The
client sends back the `frameRevision` it shows, so a still page costs no picture.
Nothing may call `invalidate()` on each poll: that makes every frame a new one. A
native `<webview>` guest keeps the pixels of the host's own display.

The bridge has explicit remote method/event inventories in
`src/main/web-server/handlers/bridgeDenyList.ts`; registering an IPC handler does
not expose it remotely. Host administration, credentials, and trusted native
request/reply channels stay private. Bridge reconnect can replay received events,
not submitted mutations: uncertain submissions require inspecting host state
before resubmitting. Disconnected diagnostics stay local rather than recursively
reporting bridge failures through the broken bridge.

Native OS notification click readiness (`notification:ready`) is acknowledged only
by host Electron renderers. `useSessionSwitchCallbacks` skips that subscription in
web-desktop and Lite; in-app toast click actions still navigate within the client.

Native Lite's periodic handshake is a health read, not the WebSocket's connection
state. Network failures and HTTP 502/503/504 retain the current view and drafts;
the native status follows the live bridge. Failed or timed-out workflow reads
return HTTP 503 after authorization is rechecked. Missing required API bindings,
authentication, host identity and compatibility failures still close access. An
acknowledged session-save rejection does not itself block a later distinct save.
A lost save acknowledgement fences further saves until authoritative in-place
recovery completes; reconnect never replays the uncertain mutation.

Opening WebSocket handshakes have deadlines, wake/network events accelerate recovery,
and sustained failures use capped jittered backoff. Terminal policy closes do not
retry. Native Lite separately supervises SSH/direct transports and renderer crashes;
automatic reconnects reuse the validated loopback port to preserve client-origin
drafts. Last-connection metadata enables startup reattachment without persisting
device credentials. Explicit disconnect, revocation, changed identity and trust
failures disable that intent. Authoritative reconciliation has an overall deadline;
each retry takes a fresh snapshot before applying newer queued events.

New AI composer submissions keep their draft and attachments while
authoritative process readiness is pending. A failed remote readiness read
returns before creating user rows or execution-queue entries and raises a
client-visible refusal; bridge reconciliation does not submit that draft.
Successful sends clear unchanged persisted text and attachments independently on
the original agent/tab, even after the user switches away, without touching the
new composer's draft or pending flush. Changed fields stay intact. The native
host still owns its local queue and existing process-reconciliation holds.

Settings hydration reads `settings:getAll` and `logger:getLogLevel` remotely but
skips the native-only `logger:getMaxLogBuffer` call. That channel stays private:
calling it from web-desktop aborts the settings patch, leaving `showToolCalls`
disabled even when OMP tool rows have arrived in the canonical transcript.

### Two Clients, One Sessions Store

The browser runs the same renderer as the desktop, which means every client
holds its **own** session tree and flushes it back into the one shared sessions
store. Nothing reconciled those trees, so an agent created in the browser never
appeared on the desktop, and one closed in the browser was resurrected the moment
the desktop's stale copy was written again (issues #1398 / #1492).

These rules keep the clients in sync:

- **Browser bootstrap is thin.** `sessions:getBootstrap` returns agent metadata and tab structure without AI tab logs, legacy session logs, or command history. The selected conversation and legacy shell output load through `sessions:getDeferredContent`; later selected tabs and every visible pane in an active tiled group load when opened. A failed pane read does not block the other visible panes. The `deferredContent` marker tells both `sessions:setMany` and `sessions:setAll` to merge any unloaded fields from the main store before saving, including snoozed tabs. A tab closed by another client is dropped from a stale browser write, and a projected agent absent from main cannot be restored by an old browser copy. A failed initial read shows Retry and keeps persistence disabled; a bridge reconnect retries it. Desktop `sessions:getAll` still reads the full tree.
- **Live content comes from the owning renderer.** Bootstrap requests set
  `metadataOnly` and return current incognito/browser/terminal inventory without
  traversing or copying transcript rows. Private `transcriptSnapshots` carry
  agent runtime, including `waiting_input`, and apply after restoration resets
  restart-only state; they never enter the stored session tree. Reconnect
  refreshes this metadata for background agents with the same stale-turn guard.
  The browser title uses `selectNeedsInputCount` to show `(N) Maestro` while
  agents await input and `Maestro` otherwise; native window titles stay unchanged.
  Deferred reads return the selected
  canonical transcript and its runtime snapshot (including errors and explicit
  cleared fields) only to their requester: request replies, including late
  replies, never fan out as `sessions:transcriptSync` events. Snapshot runtime
  applies only while the captured local turn and browser/terminal inventories
  are unchanged; newer local state takes precedence. Normal live deltas still
  apply owner-created row IDs and
  runtime state on every mirror. Incognito tabs stay out of persisted sessions
  while surviving client disconnects; only trusted native renderers may publish
  or answer snapshot requests.
- **Agent lifecycle is pushed, not polled.** `sessions:setMany` / `sessions:setAll`
  (`src/main/ipc/handlers/persistence.ts`) report what entered and left the store
  on the `sessions:lifecycleSync` channel, and every other client applies the
  delta through `useSessionLifecycleSync`
  (`src/renderer/hooks/session/useSessionLifecycleSync.ts`), strictly in arrival
  order - an add still restoring when the close for the same agent lands makes
  that close look like it names an agent this client never had. Main also
  tombstones a closed id so a peer flush already in flight cannot re-add it -
  the newest 1000, bounded by COUNT rather than age, because a suspended browser
  tab can be away for hours and no agent id is ever reused, so an old tombstone
  has nothing left to block but a stale write. Reconnect replays only a retained
  event gap from the same server epoch; otherwise the client reconciles the full
  host inventory in place without remounting the UI. Both save handlers share one
  main-process write queue. Writes carry their observed baseline and merge
  changed fields through `src/shared/sessionPersistenceMerge.ts`, preserving
  peer additions/deletions and reconciling observed tab and queue ordering.
  An absent agent is not a close: explicit `removeIds` through `setMany` are
  authoritative. Remote writes cannot replace host-owned transcripts or run
  state, and client-local navigation and drafts never become another client
  or the host renderer's view.
- **A browser save does not write conversation history.** The desktop records
  every turn itself (prompt via `process:user-input`, reply via
  `process:data`), so for each AI tab the host already has,
  `keepHostTabLogs()` (`src/main/stores/deferred-session-content.ts`) keeps
  the host's rows on both save paths. A browser can still remove a row it
  loaded (a deleted message), and its own `!command` cards are kept, since no
  other client records them, with three limits. A card older than every row the
  host holds is a leftover and is dropped (a card at timestamp 40 when the
  oldest host row is at 100). A card the host has too is taken from the
  browser only if the browser changed it since its last save, so a copy it
  merely loaded cannot put a card the host has finished back to running. And a
  card the browser saved before that the host no longer has was removed on the
  host, and stays removed. Any other row is dropped: a phone that slept
  kept rows the host had since trimmed, saved them as new, and the tab ended
  on that stale tail. Two copies of a transcript merge
  through `mergeDeferredLogs()`, which matches rows by id and returns them in
  time order; never append one copy to the other.
  Authoritative recovery advances a shared session reconciliation generation:
  lifecycle and transcript tasks already queued or awaiting a read cannot
  mutate the recovered inventory, and fresh events do not wait on the retired
  queue. Owner metadata refreshes runtime for every agent and AI tab, including
  inactive conversations whose turns completed while the client was offline.
  The host Auto Run inventory removes stopped mirrors, refreshes paused and
  running mirrors, and leaves locally owned runs intact; newer queued events
  apply after that inventory. Client drafts and navigation remain local.
- **Group writes carry their observed baseline.** `groups:setAll(groups, baseline)`
  merges changed fields on the host, preserves peer additions and untouched
  fields, and deletes only previously observed groups omitted from the incoming
  registry.
  Stale writers cannot resurrect peer deletions. Reads and writes serialize
  through the same host queue, including the pre-wipe backup, so a recovery read
  cannot overtake an accepted write. The renderer advances its baseline only
  after acknowledgement. A missing baseline is a failed save, never a replacement
  of the registry.
- **Healthy heartbeats do not imply request completion.** Initial connection and
  ordinary reads have 30-second deadlines; mutations have 120 seconds. Git
  operations and recursive directory-size reads have a bounded ten-minute
  deadline. Expiry rejects the request without automatically retrying it; an
  expired mutation remains ambiguous. Session/group persistence expiry forces
  authoritative recovery and fences stale saves.
- **Failed event application fences client writes.** Synchronous
  listener exceptions and asynchronous rejections stop dispatch and trigger
  authoritative in-place recovery. Host metadata, visible conversation content,
  and live turns refresh while mounted modals, wizard progress, unsaved file edits,
  drafts, and client navigation remain intact. Read failures retry without a page
  reload. Events received during the snapshot apply afterward, and recovery waits
  for asynchronous state application before allowing submissions. Pre-recovery
  reads and retired-socket events cannot overwrite the recovered state.
- **Recovery uses live AI-tab inventory, not disk absence.** Private owner
  metadata includes tabs acknowledged before the persistence debounce flush,
  without host drafts, attachments or transcript payloads. Missing owners mark
  cached inventory unavailable; authoritative recovery then retains the current
  workflow and waits rather than interpreting stale absence as deletion. Active
  wizard tabs that this browser runs itself survive reconciliation and subsequent
  queued tab inventories; a mirrored one follows the desktop's inventory. Canonical AI and shell rows replace pre-outage rows, including
  same-ID completions and host removals.
- **Slow-client output is bounded per connection.** Live broadcasts, replay,
  snapshots, control frames, and bridge replies share an 8 MiB pending-output
  allowance. A supported result larger than that allowance is retained once and
  delivered as native WebSocket text fragments, draining each fragment before
  sending the next; at most 8 MiB of following messages may queue behind it. This
  preserves the existing client protocol and Unicode without imposing an 8 MiB
  result-size limit. An overflowing peer closes with code 1013 and terminates
  after one second; other clients and host work continue. Reconnect uses replay
  or authoritative in-place recovery.
- **A lost save acknowledgement requires authoritative recovery.** Even when
  the host can replay every missed event, replay does not establish whether an
  unacknowledged persistence request committed. The bridge reconciles host
  state in place before allowing new saves, preserves mounted client work and the
  uncertainty notice, and never resends the uncertain mutation.
- **Transient host-health failures retain the native view.** An unanswered
  owning-renderer readiness check or failed required workflow read returns HTTP
  503 after authorization is rechecked. Native health polling retains the mounted
  view, drafts and live bridge; identity, authorization and genuine compatibility
  failures remain fatal.
- **A delayed renderer is not a dead host.** A watchdog delayed by renderer
  suspension starts a fresh probe rather than closing a healthy connection. An
  actual heartbeat timeout retires the socket locally without waiting for its
  close handshake; the next connection ignores late old-socket events. Heartbeat
  closures use private code 4000; the host records numeric close codes without
  credentials or URLs.
- **Remote clients do not take desktop ownership.** Conversation close/reopen
  requests and read-only system-prompt paths are explicitly bridged. Native
  panel persistence, orphaned Auto Run reclamation, and custom/idle notification
  commands remain desktop-owned. Remote settings omit host CLI installation,
  storage migration, and command-notification controls; client OS notifications
  remain available. Notification inbox history, read state and clear operations
  persist in client-local storage even though the shared preload exposes native
  methods; host history and trusted native navigation channels remain private.
- **Which agent a client is looking at is per-client.** Write and read it through
  `src/renderer/utils/activeSessionPersistence.ts`, never
  `window.maestro.sessions.getActiveSessionId()` directly. A browser tab reloads
  on every refocus, and reading the shared pointer landed the user on whatever
  the DESKTOP had focused instead of the agent they were working in. The read is
  a ladder: `sessionStorage` (this TAB's own choice - two web-desktop tabs share
  an origin, so a localStorage-only answer would have each tab overwriting the
  other's), then `localStorage` (the last choice made in this browser, for a
  freshly opened tab), then the shared value (a first visit should land where the
  desktop is). Browser writes stop at client view storage: only the full native
  renderer updates the shared focus used by plugins and CLI. Lite additionally
  keys its view/drafts by its stable client ID. The same rule holds LIVE: the web-desktop shim
  (`src/web-desktop/electron-shim.ts`) does not route the desktop's
  `active_session_changed` packet, and it drops the `activeTabChanged` flag off
  `tabs_changed`, which is an inventory snapshot and never a navigation request.
  With several operators connected, the desktop user switching agents used to
  yank every phone along with it.
- **A client can open the page on one tab.** Before the page loads, set
  `maestro:web-desktop:activeSessionId` to the agent id and
  `maestro:web-desktop:activeTabId` to the AI tab id, both in the same storage
  (`sessionStorage` wins over `localStorage`). This is how a
  `maestro://session/<agent>/tab/<tab>` link reaches its tab on a phone. The
  tab key is used once: `takeRequestedActiveTabId()` clears it on load, so a
  later reload does not pull the user back. A tab id that is not one of the
  agent's AI tabs is ignored.
- **One-shot turn side effects and queue consumption belong to the host.**
  `useOwnedSideEffectGate()`
  (`src/renderer/hooks/agent/internal/useOwnedSessionGate.ts`) is false on
  web-desktop. Remote clients must not write History/statistics, spawn synopses,
  dequeue work, or run completion notifications. `useQueueProcessing` also
  refuses remote consumption: queued work must survive the client disconnecting.
  Auto Run starts and controls route through `web:startAutoRun` /
  `web:controlAutoRun` to the owning renderer, not a second client-side loop.
- **A desktop wizard is mirrored, and driven through the desktop.** An inline
  wizard lives in the renderer that started it and never reaches the session
  store. The desktop publishes `AITab.wizardState` on the transcript channel
  (`SessionTranscriptPatch.wizard`) and in the tab inventory; a browser keeps it
  with `mirrored: true` (`src/renderer/utils/wizardMirror.ts`). Every action on a
  mirrored tab goes through `web:controlWizard` to the owning window. A browser's
  save never adds or removes that tab's stored row. The reverse does not exist: a
  wizard started in a browser runs in that browser only.
- **A tab the browser creates is minted by the DESKTOP, and the browser draws it
  from the answer.** `createNewAITab` (`src/renderer/hooks/tabs/internal/useAITabHandlers.ts`)
  calls `window.maestro.web.requestNewTab` rather than `createTab`, because the
  desktop owns the tab inventory: an id invented in the browser is drawn now and
  then added a SECOND time under the desktop's id by the next inventory
  broadcast. But the broadcast is not the client's cue either - it rides a 500ms
  poll, so a client that only reacted to it sat there doing nothing for up to
  half a second after the tap. The ack already carries the minted id, so the
  browser adopts it through `createTab({ id })` (the only caller allowed to pass
  an id) and the inventory sync that follows matches on it and keeps the tab this
  client already has. The broadcast can also win the race, so the adopt path
  checks for the id first and then only selects it - an inventory snapshot never
  moves a browser client's tab by itself.
- **Closing a browser conversation also goes through the desktop.** Single-tab
  and bulk AI-tab closes call `web.requestCloseTab`, which uses the existing
  window-owner-aware `closeTab` callback. The browser waits for the desktop's
  inventory snapshot instead of removing the tab locally: a local-only close
  leaves the desktop free to save the conversation again, and closing the last
  tab in both clients would mint two different replacement ids. The callback
  uses `requestFromRenderer` to wait for the owning renderer to confirm the
  actual mutation; delivery alone is NOT success. Missing tabs, a reloading
  renderer, or a timeout leave browser drafts and wizard progress intact.
  Confirmed closes record browser-local reopen history before cleanup and
  starred-transcript mirroring. Bulk actions report one combined error.
- **Browser reopen also belongs to the desktop.** `web.requestReopenTab` restores
  the browser's selected history entry by its original tab id, so another
  client's most recent close cannot be reopened by mistake. The browser adopts
  the returned id through `reopenClosedAiTabById` and retains cached/deferred
  transcript data. Its history entry is consumed only on success; an inventory
  snapshot arriving before the reply must not create a duplicate. Close and
  reopen requests share a per-agent queue in `desktopTabClose.ts`.
- **A name, star or unread mark made in the browser goes through the desktop
  too.** `renameTabThroughDesktop()`, `starTabThroughDesktop()` and
  `markTabUnreadThroughDesktop()` (`src/renderer/services/desktopTabEdit.ts`)
  show the edit at once, send it through `web.requestRenameTab` /
  `web.requestStarTab` / `web.requestMarkTabUnread`, and put the old value back
  if the desktop refuses. Automatic tab names use the same path. A dot cleared
  by looking at the tab stays local. A snooze does NOT reach the desktop, so its
  tab comes back with the next frame.
- **A `tabs_changed` frame is the whole inventory, not a list of changes.** It is
  sent when any tab of the agent changes, so `reconcileTabInventory()`
  (`src/renderer/utils/tabHelpers/inventorySync.ts`) compares it with the last
  frame, and keeps this client's names, stars and cleared dots when the desktop
  only repeated its old values. The desktop can always clear a dot, except while
  an unread mark made here is on its way (`holdUnreadMarks()`).
- **Focus the composer INSIDE the tap, never when the round trip answers.** iOS
  raises the on-screen keyboard only for a `focus()` that runs in the user
  gesture's own call stack. Deferred into a `.then()`, the caret moves and the
  keyboard stays down, so the phone user has to tap the composer anyway - which
  is the whole reason for focusing it. `useTabHandlers(inputRef)` threads the
  composer ref down for exactly this, and the textarea is not keyed on the tab,
  so it keeps focus through the switch that follows.
- **A tap that opens a surface with a text field goes through
  `openWithSoftKeyboard(open)`.** The same iOS rule, for a field that does not
  exist yet: the tap focuses a stand-in, the surface opens when the keyboard is
  up, and its own mount focus takes over. Moving focus before the keyboard is up
  cancels it, and jsdom cannot show that: check a change here in iOS Safari. The
  command palette does this, so open it with `openCommandPalette()`, never with
  `openModal('quickAction')` from a button.
- **A full-screen phone modal follows the iOS pan.** iOS pans the page to where a
  field was and only then shrinks the viewport, so a modal that stayed at the top
  of the page would take a field near its bottom off the screen.
  `--maestro-viewport-top` (in `standaloneStatusBar.ts`) carries the pan, and
  every `[data-modal-resize-key]` modal is padded by it. Do not key such a rule on
  `data-keyboard-open`: while panned, iOS shrinks `innerHeight` too and that flag
  drops.
- **Quick Chat in a browser is the desktop's chat, not a second one.**
  `openQuickChat()` opens the window in Electron and `<QuickChatModal>` in a
  browser. Both draw `<QuickChatView>`, and what differs is a `QuickChatChrome`.
  The desktop pushes only `quickChat:snapshotChanged`; the open modal reads the
  snapshot itself, one read at a time.

### Server-Injected Config

The main process injects configuration into `window.__MAESTRO_CONFIG__` inline in `index.html`, before any module runs:

```typescript
interface MaestroConfig {
	securityToken: string; // UUID - required in all API/WS/asset URLs
	sessionId: string | null; // Viewing a specific session, or null for the default view
	tabId: string | null; // Specific tab within a session
	apiBase: string; // e.g. "/$TOKEN/api"
	wsUrl: string; // e.g. "/$TOKEN/ws"
}
```

### URL Structure

```text
http://host:port/$SECURITY_TOKEN/                    # App root (web-desktop)
http://host:port/$SECURITY_TOKEN/desktop             # Same bundle, explicit path
http://host:port/$SECURITY_TOKEN/session/$SESSION_ID # Deep link into a session
```

The security token is a UUID that must be present in all API, WebSocket, and asset URLs. Static routing lives in `src/main/web-server/routes/staticRoutes.ts`; the token root, `/desktop` and `/session/:id` all serve the web-desktop bundle's `index.html`. A request without the token is redirected to `https://runmaestro.ai`, the same for every path (`tokenless.ts`). The link-preview image is hosted there too (`social-preview.ts`), because this server serves nothing without a token.

### Web Login (Encore Feature `webLogin`)

An OPTIONAL second factor over the path token. With the flag off nothing below is consulted and the interface is reached exactly as before.

- **Factor 1 is the path token.** It makes the URL unguessable, and it is also the thing a user pastes into a group chat by accident.
- **Factor 2 is the session cookie.** `maestro_web_session`, issued by `POST /<token>/auth/login`, `Path=/<token>`, `HttpOnly`, `SameSite=Strict`, and `Secure` only when `x-forwarded-proto: https` says a tunnel terminated TLS (the LAN server is plain HTTP, where a `Secure` cookie is silently dropped). Wire shapes: `src/shared/webLogin.ts`. Accounts and sessions: `src/main/web-server/auth/web-user-store.ts` (`web-users.json`, deliberately not a settings key - `settings:getAll` is reachable over the bridge).
- **`maestro-cli` is admitted by a secret, never by its address.** The CLI reads a per-boot `cliSecret` from `cli-server.json` and sends it as `CLI_SECRET_HEADER` on its WebSocket upgrade (`auth/cli-secret.ts`). Do NOT reintroduce a `127.0.0.1` exemption: the Cloudflare tunnel (`cloudflared tunnel --url http://localhost:<port>`) and any local reverse proxy deliver every REMOTE request over a loopback connection, so an address check would wave the whole internet through the moment Remote Control was on - the exact path a login exists to protect. A browser cannot set a header on an upgrade and a remote caller cannot read the file. `resolveWebRequestAuth()` / `isWebRequestAuthorized()` in `auth/web-login-policy.ts` are the only two questions any enforcement point asks.
- **Enforcement is one global `preHandler`** (`auth/web-login-hook.ts`, registered in `WebServer.setupMiddleware`), deny-by-default under `/<token>/` so a route added later is covered the moment it exists. The allow-list is the login flow, the PWA/static assets, the HTML index routes (which redirect to the form themselves, since a 401 JSON body has nothing to click) and `/<token>/ws` (which closes with `WEB_LOGIN_WS_CLOSE_CODE` = 4401 in `wsRoute.ts`). The Concerto routes and the tunnel probe sit outside the prefix and are never touched. Never decide on the raw `request.url`: the router decodes escapes, routes `http://any-host/<token>/...` by its path and reads `*<token>/...` from the second character, so `/%74oken/api/...` ran the gated handler while the raw string sat outside `/<token>`. The hook opens only when BOTH the matched route (`request.routeOptions.url`) and the percent-decoded target are on the allow-list, and fails closed on a target that is not origin-form, a malformed escape, or an encoded slash under the token.
- **`webLogin:*` is refused over the bridge** (`handlers/bridgeDenyList.ts`, matched by PREFIX). The desktop is the administrator: a browser that could call `webLogin:createUser` could mint itself an account from inside the session the gate constrains, and the same channels read the file holding every password hash.
- **Acting user.** Every `bridge.invoke` dispatch runs inside `runAsActingUser(client.user, ...)` (`auth/acting-user.ts`), an AsyncLocalStorage context, so main-side code asks `getActingUser()` instead of threading a user through hundreds of handler signatures. `undefined` means "the desktop" - `maestro-cli`, or any client while the gate is off.
- **The login page is rendered in MAIN** (`auth/login-page.ts`), not shipped in the bundle: the bundle is what the gate protects, so serving the app's JavaScript and then asking it to draw a form would hand the renderer to an unauthenticated browser and only then ask who it is. It paints with the user's active theme.
- **Revocation.** A cookie is checked at the upgrade and never again (re-resolving per frame would put a file read in front of every keystroke), so `WebServer` subscribes to `getWebUserStore().onChange(...)` and closes any live socket whose SESSION no longer resolves, with the same 4401. Keyed on the session (`WebClient.sessionId`), not the account: a password reset and a logout remove the session and keep the account, and both are exactly when a stolen socket has to die. The shim (`src/web-desktop/electron-shim.ts`) navigates to `/<token>/login` on that code instead of reconnecting.
- **What the page knows.** `staticRoutes.ts` injects `webLoginUser` and `webLoginRequired` into `window.__MAESTRO_CONFIG__` (typed in `src/shared/webClientConfig.ts`). They answer different questions: no user with the gate ON is `maestro-cli`, no user with it OFF is the feature simply unused. The login page's `next` is validated server-side by `safeNextPath()` (a path under THIS token, control characters stripped first, because the URL parser drops tabs and `/<TAB>/evil.example` is `//evil.example` to a browser).

---

## Touch, Keyboard & Voice Hooks

Because the browser runs the desktop renderer, all touch/mobile behavior lives **inside `src/renderer`**, gated at runtime so it stays inert on the native desktop app. There is no separate mobile hook tree.

### Touch primitives - `src/renderer/utils/touch.ts`

Canonical touch helpers. Do NOT re-derive `navigator.vibrate` calls or `matchMedia('(pointer: coarse)')` queries. Also documented in [SHARED-UTILS.md](SHARED-UTILS.md).

| Export               | Purpose                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `isCoarsePointer()`  | True when the primary pointer is a finger/stylus. Gate touch-only UI on it.                     |
| `isTapGesture()`     | True when a touchstart/touchend pair is a tap (within `tapMoveTolerance`), not a scroll.        |
| `triggerHaptic()`    | Fire `navigator.vibrate` when supported; no-op otherwise. Defaults to a 10ms tap.               |
| `supportsHaptics()`  | Whether `navigator.vibrate` exists.                                                             |
| `HAPTIC_PATTERNS`    | Named vibrate patterns: `tap`, `send`, `interrupt`, `success`, `error`.                         |
| `GESTURE_THRESHOLDS` | Gesture tuning: `swipeDistance`, `swipeTime`, `pullToRefresh`, `longPress`, `tapMoveTolerance`. |
| `MIN_TOUCH_TARGET`   | `44` - minimum touch target (px) per Apple HIG.                                                 |

### Hoisted hooks - `src/renderer/hooks/utils/`

These were lifted out of the legacy mobile bundle and now serve the renderer everywhere:

| Hook                    | Purpose                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `useKeyboardVisibility` | Tracks the virtual keyboard and publishes the `--keyboard-offset` CSS custom property so the active row rises above the soft keyboard. |
| `useLongPress`          | Scroll-aware long-press that opens right-click affordances (context menus, tab overlays). Built on `isTapGesture()`.                   |
| `useSwipeGestures`      | Directional swipe detection (drawer edge-swipe, session switching).                                                                    |
| `useVoiceInput`         | Voice-to-text via the Web Speech API for the AI input area.                                                                            |

### Terminal touch support

Added in Phase 06 for the xterm terminal:

- `src/renderer/components/TerminalTouchBar.tsx` - a compact key bar (Esc, Tab, sticky Ctrl, arrows, Enter) docked above the terminal on coarse-pointer devices. Buttons fire on `onPointerDown` with `preventDefault()` so terminal focus and the soft keyboard are never stolen.
- `src/renderer/utils/terminalKeys.ts` - shared `TERMINAL_KEY_SEQUENCES` and `toControlChar`, consumed by both the touch bar and `XTerminal.tsx` (sticky-Ctrl folds the next typed character into its control code). Key writes go through the SAME PTY path as keyboard input (`window.maestro.process.write`).
- `XTerminal.tsx` calls `term.focus()` on a genuine tap (`isTapGesture`) so mobile browsers reliably raise the soft keyboard.

---

## Phone Layout

Phones get the desktop renderer with a **phone layout**: fewer controls, icon-only toolbars, full-screen drawers, and sheets instead of anchored popovers. One predicate decides when that applies, and everything below keys off it.

### The predicate - `usePhoneLayout()` / `isPhoneLayout()`

`src/renderer/hooks/ui/useViewportBreakpoint.ts`. True for the web-desktop bundle at the `xs` breakpoint (below 640px, a phone held upright). Its CSS twin is `html[data-runtime='web-desktop'][data-bp='xs']` (the "Phone layout" section of `src/renderer/index.css`), so a surface simplified in JS and one simplified in CSS agree about when a phone is a phone.

In a component, reach for the CSS twin through the `phone:` Tailwind variant (`tailwind.config.mjs`): `px-6 phone:px-3`, `phone:flex-wrap`, `phone:hidden`. Use `phone:!w-full` to beat an inline style. Take the hook only when a phone renders different CONTENT or behaves differently; a hook that only swaps class names costs a re-render for nothing.

It is viewport-driven on purpose, not pointer-driven: space is the constraint, and a desktop browser squeezed to phone width gets the same layout, which is also what makes it testable without touch emulation. Touch GESTURES (long-press, swipe) gate on `isCoarsePointer()` separately, because a tablet has a finger without being short on room. The native Electron app never reports phone layout, however narrow its window.

### What changes on a phone

| Surface                                        | Desktop                                                                                                                                                       | Phone                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tab bar magnifier (`SearchPopover`)            | Menu: search tabs / messages / all tabs / snoozed                                                                                                             | Opens the tab switcher directly                                                                                                                                                                                                                                                                           |
| Tab switcher (`TabSwitcherModal`)              | Resizable modal, mode pills, id / tokens / cost / gauge per row, keyboard legend                                                                              | Full screen, open tabs only, name + kind glyph + star + close per row (`PhoneTabRow`)                                                                                                                                                                                                                     |
| Tab chip actions (all five chip types)         | Hover opens an anchored popover; on touch, tapping the active tab opened it                                                                                   | Tap always selects; LONG-PRESS opens a bottom sheet (`TabOverlayPortal`); native drag off                                                                                                                                                                                                                 |
| Left / Right drawers                           | 320px overlays over a backdrop                                                                                                                                | Full screen; close by swipe (the handlers ride the drawer itself, see `AppShell`), the panel's own close button, or by picking anything listed in them                                                                                                                                                    |
| Left Bar rows (`SessionItem`)                  | Name, provider line, location pills, bookmark, git count, Cue / startup glyphs                                                                                | Name and status dot; AUTO / ERR / unread / wizard state stays                                                                                                                                                                                                                                             |
| Auto Run toolbar and editor bar, Files toolbar | Icon + label                                                                                                                                                  | Icon only; the label lives on as the tooltip / accessible name                                                                                                                                                                                                                                            |
| Auto Run document row                          | Dropdown + new / refresh / folder buttons                                                                                                                     | Dropdown only ("Change Folder..." stays in its footer)                                                                                                                                                                                                                                                    |
| Composer (`InputArea`, `GroupChatInput`)       | Always shown                                                                                                                                                  | Folds behind `PhoneComposerHandle` (default folded, remembered per surface in `phone.composer.collapsed` and `phone.groupChatComposer.collapsed`); tap or swipe reveals it                                                                                                                                |
| Composer toolbar (`ToolbarControls`)           | Prompt composer, attach, mic, model + effort pills, History / Access / Thinking / Enter-to-send toggles, and a send + notification-bell column beside the box | Attach, mic, send (centre), and a "..." on one row. The pencil and the bell are dropped, everything else moves into `ComposerOptionsSheet` - a bottom sheet with Switch Agent and Next Unread in its header, over expandable sections                                                                     |
| Modals                                         | Escape / close pill                                                                                                                                           | Same, plus a swipe down from the top band closes the top layer (`useLayerSwipeDismiss`)                                                                                                                                                                                                                   |
| Resizable modals (`data-modal-resize-key`)     | Remembered size, clamped inside a padded overlay, resize grips                                                                                                | Full screen, no grips, no overlay padding (one CSS rule in the "Phone layout" block)                                                                                                                                                                                                                      |
| Turn setting pills (`data-turn-setting-pill`)  | Model and effort badges in the message footer and on every queued-item row                                                                                    | Hidden by one CSS rule. Readouts, not controls: the queued card's footer is a three-column grid whose Force Send button and four-icon cluster cannot yield width, so at 390px they overflowed into the centered pills and all three groups painted on top of each other                                   |
| Keyboard hints (`data-shortcut-hint`)          | Chord badges beside menu rows, keycap in search boxes, arrow-key legends in footers                                                                           | Hidden, all of them, by one CSS rule                                                                                                                                                                                                                                                                      |
| Command palette                                | Number badges for Cmd+1..9, chord badges on rows                                                                                                              | Neither                                                                                                                                                                                                                                                                                                   |
| Hamburger menu                                 | Every entry                                                                                                                                                   | A `PhoneBottomSheet`; no "Keyboard Shortcuts", no "Introductory Tour" (nothing to press, nowhere to anchor)                                                                                                                                                                                               |
| Main panel                                     | 400px floor so the header survives two sidebars                                                                                                               | No floor: the panel is the screen, and the floor pushed the header's last button off it                                                                                                                                                                                                                   |
| Main panel header readouts                     | Session cost pill, context-remaining %, LOCAL badge                                                                                                           | All three hidden by one CSS rule (`.header-cost-widget`, `.header-context-widget`, `.header-local-badge`). Readouts, not controls: cost and context live on in the Usage Dashboard and the context timeline, and the LOCAL badge has no behavior. The git pill's icon and menu stay                       |
| Main panel AUTO pill (`MainPanelHeader`)       | Wand, "AUTO", the task count or goal percent, and a worktree branch icon                                                                                      | The wand alone in the red button. The label, the count and the branch fold into its tooltip, and an `aria-label` gives the now text-free button a name. It is a CONTROL, not a readout, so it is narrowed rather than hidden - tapping it still stops the run                                             |
| Left drawer after picking a row in it          | Stays open                                                                                                                                                    | Closes on the TAP, via `uiStore.closeLeftSidebarForNavigation()` - an agent row, a group chat, a starred session, and every `jumpToAgent()`. Not an effect keyed on the active id: a group chat never moves `activeSessionId`, and a row that is already active moves nothing at all                      |
| Right drawer after opening something in it     | Stays open                                                                                                                                                    | Closes on the OPEN, via `uiStore.closeRightPanelForNavigation()` from `handleOpenFileTab` - including re-previewing the file that is already the active tab, and media, which never becomes a tab. The `activeTabKey` effect in `App.tsx` is the net for everything else (a session resumed from History) |
| Files panel context menu                       | Every entry                                                                                                                                                   | The three Document Graph entries (per-file, per-folder, multi-selection) are dropped via `usePhoneLayout()` in `FileTreeContextMenu`. A ROOM gate, not a capability gate: the graph is a pan-and-zoom canvas that needs space to be worth opening, and the menu already overflows a 390px screen          |
| Usage Dashboard, Director's Notes headers      | Full title, labeled export button, wrapping tab rows                                                                                                          | Usage Dashboard: a title row and a controls row (select, icon-only export, share). Director's Notes: single-line title, short tab labels in a sideways-scrolling strip, the activity graph on its own row                                                                                                 |
| Usage Dashboard body                           | 24px content padding, two-to-six-column metric grids, `440px` tile floors, seven axis labels, a day label per heatmap column, three equal footer columns      | 12px padding; metric grids drop to one column below 440px of content (`layout.isTiny`); tile grids floor at `min(<width>, 100%)`; charts take a four-label axis budget; the heatmap strides its day labels; the footer becomes the per-tab summary plus the database chip                                 |
| New Agent choice                               | Two tiles side by side                                                                                                                                        | Stacked                                                                                                                                                                                                                                                                                                   |
| Terminal key bar                               | Fixed 44px keys                                                                                                                                               | Keys share the row width so all eight fit                                                                                                                                                                                                                                                                 |
| System Logs                                    | "Maestro System Logs" plus an entry count; search reachable only by Cmd+F                                                                                     | "System Logs", no count, a Search button in the header (kept on desktop too); the level filter row scrolls sideways                                                                                                                                                                                       |
| Agent Sessions                                 | Search box, Named / Show All, and the mode dropdown on one row                                                                                                | Search box on its own row with the filters beneath it; the stats bar and each row's chips stop breaking mid-item                                                                                                                                                                                          |
| File preview stats strip                       | Size / Lines / Tokens / Modified / Created on one line                                                                                                        | The same line, scrolling sideways instead of wrapping into three-line columns                                                                                                                                                                                                                             |
| New tab menu                                   | Chord beside each row                                                                                                                                         | No chords                                                                                                                                                                                                                                                                                                 |
| Group chat message rows (`GroupChatMessages`)  | Timestamp in a fixed `w-20` gutter beside the bubble                                                                                                          | The row stacks: timestamp above, bubble full width. The gutter cost ~96px of a 390px screen. Same `sm` breakpoint and gutter width as the AI Terminal's own rows                                                                                                                                          |
| Group chat side panel (`GroupChatRightPanel`)  | Resizable fixed-px panel, a flex sibling of the chat                                                                                                          | Full screen and `fixed`, so it leaves the flex row. As a sibling it overflowed the viewport, pushed the History tab off screen, and crushed the chat to about one glyph per line down the edge. The resize handle is dropped                                                                              |
| Transcript images                              | `maestro-image://` protocol                                                                                                                                   | Rewritten to `/<token>/api/images/<name>` by `displayImageSrc()`; a browser cannot load the custom scheme                                                                                                                                                                                                 |

### Rules for a new surface

- Gate a simplification on `usePhoneLayout()` (or the CSS twin), never on `isCoarsePointer()` alone.
- A touch AFFORDANCE that changes what a mouse sees (always-visible row actions, tap instead of hover) gates on `isCoarsePointer()`; use `LongPressable` for long-press and `useSwipeGestures` for swipes rather than hand-rolling timers. A handler wired to `onTouch*` needs no pointer gate at all: it only ever runs for a touch, and the query fails on a tablet with a trackpad attached, where the primary pointer is fine and the finger still works.
- A swipe gesture reuses the shared start guards in `src/renderer/utils/touch.ts`: `SWIPE_START_IGNORED_SELECTOR` (text fields, resize grips, `data-no-swipe-dismiss`) and, for a horizontal swipe, `swipeWouldScroll()` so a tab strip or a wide table keeps its own scroll.
- A tab chip's menu renders through `TabOverlayPortal`; do not `createPortal` a `fixed z-[100]` shell by hand. Any OTHER surface that needs a bottom sheet uses `<PhoneBottomSheet>` directly - it is the shell `TabOverlayPortal` itself draws, so the scrim, the grip swipe, the close button and the safe-area padding are written once.
- A three-state setting that tap-cycles beside a mouse becomes a LIST on a phone. Cycling one step per tap hides the options, offers no way back, and makes the user tap through a state they did not want (see `ComposerOptionsSheet`, which lists Access, Thinking, Effort, and Model instead of stepping them). Write the "set this mode" field patch beside the existing cycle patch in `tabHelpers/focusFields.ts` and have the cycle delegate to it, rather than adding a second copy of the invariant.
- A control that hides its label on a phone keeps its `title` (or `aria-label`), so it keeps an accessible name and a long-press tooltip. In a panel header that is `<HeaderActionButton iconOnlyOnPhone>`; elsewhere wrap the label in `phone:sr-only` or `phone:hidden` plus an `aria-label`.
- A header that can be the top row of the window renders `<SidebarOpenerButton>` (`src/renderer/components/ui/SidebarOpenerButton.tsx`). Without it a phone user who lands there cannot reach the Left Bar.
- A native `<select>` is as wide as its longest option. Beside other controls, give it `min-w-0` and let it shrink.
- Any keyboard-only hint (a chord badge, a `<kbd>` keycap in a search box, an `↑↓ navigate` legend) carries `data-shortcut-hint`; the phone stylesheet hides them all. Do not gate one in JSX.
- A readout that shares a crowded row with controls carries an attribute the phone stylesheet hides, the same way `data-shortcut-hint` works: `data-turn-setting-pill` retires the model and effort badges. Hide the readout, keep every control - a control is narrowed (icon-only, label into the tooltip) rather than dropped.
- **A fixed pixel width in a layout rule is what overflows a phone**, and it fails in three shapes that all read as one bug (the tab scrolls sideways and the values are unreadable): a `minmax(440px, 1fr)` grid floor produces a 440px track in a 340px column, so floor it at `min(<width>, 100%)`; a `repeat(<n>, 1fr)` with a hard-coded `n` has no responsive rung at all, so use `auto-fit` over a floor; and a row of `w-44` + `whitespace-nowrap` + gaps can add up to more than the screen before the flexible child gets any, so wrap it below `sm`. Measure rather than eyeball: compare the scroll container's `scrollWidth` to its `clientWidth` per tab, then report the outermost element whose `right` exceeds the container's.
- A metric tile that TRUNCATES its value needs a column rung one step earlier than one that wraps. Two Auto Run tiles in a phone's content column rendered `4h 3...` and `10m ...`, which is the whole point of the tile gone; a wrapping card merely gets taller.
- A modal that should fill a phone needs nothing: passing a `resizeKey` (or stamping `data-modal-resize-key`) is what the phone stylesheet keys on, for the full-screen size AND for the status-bar / home-indicator padding on the overlay (`:has(> [data-modal-resize-key])`). A bespoke `fixed inset-0` shell no longer has to carry `.modal-overlay` to get the padding - nine of them did not, and each floated with a dead band above and below and its top edge under the iOS status-bar layer that swallows taps. A small dialog that should stay a dialog passes no key.
- A control whose only pointer path is a double-click gets a single-tap path under `isCoarsePointer()`. A finger cannot double-tap (iOS reserves the gesture and the home-screen web app never dispatches `dblclick`), and a phone has no Enter key, so the surface opens and then answers every tap with nothing. Where a click was inert, the coarse branch accepts on the first click (`SlashCommandPopover`, `DataGrid`, `CsvTableRenderer`); where the first click has a job, it accepts on the second tap of the row already picked (`ModelEffortModal`). The mouse path is unchanged. Test it with `setCoarsePointer()` / `restorePointer()` from `src/__tests__/helpers/mockPointer.ts`.
- There is no 44px tap-target floor. The web-desktop bundle loads only `src/renderer/index.css`, so header icons measure 26px and a tab's close x 18px. Grow a small control's hit area with a `::before` that hangs past its edges (`[data-tab-close]`, `.resize-handle`), never with a blanket `min-height`, which would stretch every dense row the codebase sizes by hand.
- A tab chip is capped at `60vw` and only its label (`data-tab-label`) ellipsizes. Uncapped `whitespace-nowrap` labels made a chip wider than the strip between the two sticky clusters, and the keep-active-visible scroll then left the close x painted under the "+". A new chip type marks its label and its close button (`data-tab-close`) with the attributes; the rules key on those.
- A surface that pans on drag (a canvas, a graph) opts out of the swipe-to-dismiss safety net with `data-no-swipe-dismiss` on its root.
- Never host a gesture in an invisible `position: fixed` strip. The drawer-opening edge swipes used to live in two such strips, and the left one sat above the tab bar and swallowed every tap on the magnifier and the first chip. Gate the gesture on WHERE the touch starts instead (`useEdgeSwipeHandlers`, spread on the app shell).
- A sheet that covers the element that opened it must ignore the synthesized mouse and click events that trail a long-press release (`PHONE_SHEET_SCRIM_ARM_MS`, the `scrimArmMs` default on `<PhoneBottomSheet>`), or it closes the instant the finger lifts. A sheet opened by a plain TAP has no such trailer and passes `scrimArmMs={0}`, so its first dismissal is not swallowed.

---

### Tablets

A tablet is not a phone and not a desktop: it has a finger and it has room. An
iPad mini is 744pt wide upright (`sm`, so the panels are drawers) and 1133pt
sideways (`lg`, so they are columns), and the same person turns it between the
two. Nothing may therefore depend on "narrow" to work for a finger.

- **Side panel swipes work at every width** (`useDrawerSwipes`). Swipe in from
  the left or right screen edge to open the Left Bar or Right Bar; swipe an open
  panel toward its own edge to close it. As drawers one is open at a time and
  the backdrop closes it. As columns both can be open, so each edge is armed on
  its own and each panel closes only itself. The gesture was once armed only
  below 768px, which left a sideways tablet with the header buttons alone.
- **Anything with previous / next pages with a swipe** (`useSwipeNavigation`).
  Swipe left for the next item, right for the previous one: image lightboxes,
  History and table-row detail, calendar months, tour steps, the media queue,
  Did You Know tips, Crew pushbacks and Crew replay beats. A
  new surface with chevrons spreads the same hook on its content.
- **Sizes and positions belong to the device.** A browser keeps its own side
  panel widths, modal sizes, textarea heights, floating player rect and Concerto
  stage position in `localStorage` (`clientViewSettings.ts`) and never reads or
  writes the desktop's copies. Sizes picked for a 27 inch monitor are wrong on a
  744pt screen, and a drag on the tablet must not rearrange the desktop.
- **The grip resizes columns and tablet drawers alike.** At `sm` in web-desktop
  the drawer takes its width from `--maestro-side-panel-width` (capped at
  85vw); the base drawer rule's `!important` width used to swallow the drag.
  Phone drawers are full-width and have no grip.
- **Both panels are open only when both fit** (`useSidePanelFit`). The Left Bar,
  a 300px main panel, and a 360px Right Bar need 916pt at the default Left Bar
  width. An upright iPad Air (820pt) or Pro 11 (834pt) does not have it, so
  opening one panel there folds the other instead of pushing the Right Bar off
  the screen.
- **The coarse-pointer reveal skips tooltips.** `(pointer: coarse)` forces every
  `opacity-0 group-hover:opacity-100` control visible, because a finger cannot
  hover. A hover tooltip uses the same classes, so the rule excludes anything
  carrying `pointer-events-none`. Without that, the folded Left Bar (shown at
  `sm` and up, hidden on a phone) painted the hover card of every agent over
  the main panel at once. A new hover tooltip must carry `pointer-events-none`.
- **Size a row to its container, not the viewport.** With both panels open at
  1133pt the main panel is about 490px wide while the viewport still reads
  `lg`, so an `isNarrow` branch never fires. The composer toolbar overlapped its
  own pills there until its primary group stopped shrinking and let the toggle
  group wrap. Reach for `flex-wrap` with unshrinkable groups, `FittingPillRow`,
  or `useElementWidth()` before a viewport breakpoint.

Verify a tablet change the same way as a phone change, with the emulated
viewport set to 744x1133 and 1133x744 and touch emulation on.

---

### Standalone mode (iOS home screen)

Opened as a page in Safari, the web view sits below the browser chrome and
`env(safe-area-inset-top)` is 0. Added to the Home Screen with the
`black-translucent` status bar the entry HTML declares, the same page runs under
the status bar and has to clear it itself. Measured on an iPhone 16 Pro (iOS 26.5
simulator, 402x874pt):

| Value                                                             | Safari tab | Home-screen web app |
| ----------------------------------------------------------------- | ---------- | ------------------- |
| `innerHeight`, `100dvh`                                           | 714        | 874                 |
| `100svh`, `documentElement.clientHeight`, `html { height: 100% }` | 714        | **812**             |
| `env(safe-area-inset-top)` / `-bottom`                            | 0 / 0      | 62 / 34             |

Two rules in the "Home-screen web apps on iOS" block of `src/renderer/index.css`
follow from that table, and both are inert everywhere else because every other
runtime reports 0 for the insets and the same value for `100%` and `100dvh`:

- **The roots are `100dvh`, not `100%`.** `100%` is the small viewport, so the
  874pt shell inside an 812pt `#root` with `overflow: hidden` was clipped at the
  status-bar line, and the band under the composer showed the boot background
  from the entry HTML (`#0a0a0a`). That band is what a tester reported as the
  app "not reaching the bottom".
- **The shell, the floating drawers and the phone modal overlay pad by
  `--maestro-top-inset`.** iOS 26 draws a frosted status bar layer over any
  content under the bar and swallows taps in that band, so a header laid out at
  `y = 0` is dimmed, blurred and dead. The hamburger lived there, which is why
  the left-edge swipe was the only way to the menu.

### A dead button on the phone is usually the bridge, not the button

Every `window.maestro.*` call in the browser is a `bridge.invoke` frame over one
WebSocket (`src/web-desktop/electron-shim.ts`). These properties of that path make
a working control look broken, and each is fixed in the bridge rather than per
caller:

- **A suspended socket does not reliably fire `close`.** iOS freezes the
  connection on app switch and screen lock, and the tab can come back with
  `readyState === OPEN` on a socket whose peer is gone. An invoke then parks in
  `pending` forever - no resolve, no reject, no error. `BridgeClient` now probes
  with the server's existing `ping` every 15s and closes the socket if no frame
  arrives within 8s, because `close` is the one path that already rejects every
  pending invoke and schedules a resuming reconnect. Any inbound frame counts as
  proof of life, not just a `pong`.
- **`ipcRenderer.send` and `ipcRenderer.invoke` are different directions.**
  `invoke` pairs with `ipcMain.handle`; `send` is fire-and-forget and pairs with
  `ipcMain.on`, which appears nowhere in the `_invokeHandlers` map. The shim has
  only one frame type, so it routes both through `bridge.invoke` - and every
  send-style API used to be a silent no-op in a browser, because the server
  answered "No ipcMain handler registered" and the shim's `send` wrapper, which
  cannot throw at its caller, logged it and swallowed it. `handleBridgeInvoke`
  now falls back to `ipcMain.emit` when a channel has `on` listeners. This was
  per-DIRECTION, not per-channel: any `send` API added later was born broken.

- **The bridge is an allowlist.** A channel that `METHODS` / `EVENTS` in
  `src/main/web-server/handlers/bridgeDenyList.ts` does not name is refused, so a
  new IPC channel behind a control the browser draws is born dead there. Add the
  name in the same change, or do not draw the control. `/btw`, Steer, a group
  chat's workflow strip, and Suspend in the Cue modal all shipped without it.
- **A browser never holds an agent's env vars**, so any turn it asks main to run
  as an agent needs them put back on the host: `withHostAgentEnv()` for
  `process:spawn`, and one row in `HELPER_TURN_ENV`
  (`src/main/web-server/handlers/remoteSpawnEnv.ts`) for a one-shot helper turn.
  Without it the turn runs on the default provider account.
- **A steer runs on the desktop.** `process:steer` stays off the bridge: the turn,
  its queue, and the transcript verdict belong to the desktop, so a browser's
  `steerQueuedItem()` asks through `web:requestSteerQueueItem`, the callback
  behind `maestro-cli queue steer`, and parks nothing itself.

When a control genuinely does nothing on the phone but works on the desktop,
check for one more shape before hunting the component: a handler that `await`s an
IPC call **before** it renders anything. `probeSessionAiProcesses` did, so a slow
or hung round trip meant Enter produced no bubble, no queued card, and no error.
Draw the optimistic state first, or bound the call.

---

### The keyboard is not a viewport change

On iOS the on-screen keyboard slides **over** the layout viewport rather than
shrinking it, so `100dvh` is unchanged while the bottom ~45% of the screen is
covered. A full-screen phone modal sized to `100dvh` therefore keeps its full
height with its lower half behind the keys.

That is invisible until a surface autofocuses a text field on open, which both
search surfaces did: the command palette (`useFocusAfterRender` on its input) and
the tab switcher (`useFocusOnMount`). The keyboard was up from the first frame,
so the results list was born buried - the user could type to filter, but the rows
they were trying to scroll through were behind the keyboard. It reads as "I can
search but I can't scroll the list."

Two rules follow, and a phone surface with a list and a filter box needs both:

- **Size a full-screen phone modal to `var(--maestro-viewport-height, 100dvh)`,
  never bare `100dvh`.** That variable is `visualViewport.height`, the half that
  the keyboard does shrink, republished on every `visualViewport` resize by
  `installStandaloneStatusBarInset()`. The `100dvh` fallback covers a browser
  with no `visualViewport`, where the two are the same number anyway.
- **Do not autofocus the filter input on a phone.** Gate it on
  `usePhoneLayout()` - `useFocusAfterRender(ref, !phone)` or
  `useFocusOnMount(ref, undefined, !phone)`. The list is what the surface is for;
  a phone user taps the field when they want to type, and on the desktop the
  keyboard-first focus costs nothing and stays.

---

`--maestro-top-inset` is `max(env(safe-area-inset-top), var(--maestro-status-bar-inset))`.
The second operand exists because WebKit sometimes reports the inset as 0 and
shortens the viewport by the bar height instead
([WebKit bug 301994](https://bugs.webkit.org/show_bug.cgi?id=301994), reopened
against iOS 26.5 and the iOS 27 beta). `installStandaloneStatusBarInset()` in
`src/renderer/utils/standaloneStatusBar.ts` publishes `screen.height - innerHeight`
for a portrait home-screen web app, and the web bootstrap calls it before the
renderer loads. The fade itself is Apple's layer, not a Maestro gradient: the only
top gradient in the stylesheet is the light `chrome-sheen`, which also renders in
a Safari tab where no fade appears.

**Verifying on a simulator.** `xcrun simctl` cannot add a page to the Home
Screen, and the share sheet is the one Safari surface neither the accessibility
bridge nor synthesized taps reach. A configuration profile with a
`com.apple.webClip.managed` payload (`FullScreen` true) served with the
`application/x-apple-aspen-config` MIME type installs through Safari's download
prompt and Settings, all of which the Simulator exposes to macOS accessibility, and
the resulting web clip runs with `navigator.standalone === true`. Have the probe
page beacon its numbers to the serving host; screenshots are not needed for them.

## PWA (Progressive Web App)

The install prompt, offline shell, and app icons come from a small set of static assets in `src/web/`.

### Assets - `src/web/public/`

```text
src/web/public/
├── manifest.json       # PWA manifest (name, icons, display, theme color)
├── sw.js               # Service worker (offline shell, static asset caching)
└── icons/              # icon-72x72 ... icon-512x512 (8 sizes)
```

The web-desktop Vite config sets `publicDir: src/web/public`, so a `build:web-desktop` copies these into `dist/web-desktop/` alongside the app. This is the only consumer of `src/web/public/`.

### Serving

- `WebServer.resolveWebAssetsPath()` probes the web-desktop bundle root for `manifest.json` and sets `webAssetsPath` to it (== the bundle root). If the bundle is unbuilt it logs a warning and the PWA routes return 404.
- `staticRoutes.ts` serves `/$TOKEN/manifest.json` and `/$TOKEN/sw.js` (cached) from `webAssetsPath`.
- `WebServer.ts` mounts `/$TOKEN/icons/` from `webAssetsPath/icons`.

### Registration - `src/web/utils/serviceWorker.ts`

`registerServiceWorker()` (called from `bootstrap.ts`) reads the security token from `window.__MAESTRO_CONFIG__` and registers `/$TOKEN/sw.js` at scope `/$TOKEN/`. It swallows its own failures (unsupported browser, registration error) so it never affects boot. Its only dependency inside `src/web/` is `src/web/utils/logger.ts`.

**All of `src/web/`:** `public/`, `utils/serviceWorker.ts`, and its dependency `utils/logger.ts`. Do not add browser UI here; it belongs in `src/renderer/`.

---

## Deferred: web-server/callbacks/\*.ts

Main-to-renderer push events only reach browser clients when they go through `safeSend` (`src/main/utils/safe-send.ts`), which fans each event out to the desktop `webContents` AND to the web-desktop bridge via `broadcastBridgeEvent`. The Phase 01 migration routed the session/app data sends across the IPC handlers through `safeSend` so web clients stop silently missing group chat, stats, Cue, and Auto Run events.

`src/main/web-server/web-server-factory.ts` and the per-domain callback modules it wires up (`src/main/web-server/callbacks/*.ts`) were deliberately left out of that migration. Their ~60 direct `webContents.send(...)` calls are not new events originating in the main process: they mirror actions that a web client already performed (over the WebSocket bridge) back onto the desktop renderer so the two surfaces stay in sync. Bridging those sends through `safeSend` would echo each web-originated action straight back to the web client that initiated it, causing duplicate state updates and feedback loops.

Wiring the factory into the bridge therefore requires an echo-suppression design (for example, tagging each mirrored event with its originating client id and having the bridge skip re-delivering it to that origin) before the sends can safely fan out. That work is out of scope for the safeSend parity pass and is tracked as a separate effort. Until then, leave the `web-server-factory.ts` / `callbacks/*.ts` sends as direct `webContents.send(...)` calls.

---

## Key Files Reference

| Concern               | Primary Files                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser entry / boot  | `src/web-desktop/bootstrap.ts`, `src/web-desktop/index.html`                                                                                                                    |
| Electron/Sentry shims | `src/web-desktop/electron-shim.ts`, `src/web-desktop/sentry-shim.ts`                                                                                                            |
| Bundle build          | `vite.config.web-desktop.mts` (`npm run dev:web-desktop` / `build:web-desktop`)                                                                                                 |
| Web server + bridge   | `src/main/web-server/WebServer.ts`, `src/main/web-server/routes/staticRoutes.ts`                                                                                                |
| Push-event fan-out    | `src/main/utils/safe-send.ts` (`broadcastBridgeEvent`)                                                                                                                          |
| Cross-client sessions | `src/renderer/hooks/session/useSessionLifecycleSync.ts`, `src/renderer/utils/activeSessionPersistence.ts`                                                                       |
| Touch primitives      | `src/renderer/utils/touch.ts`                                                                                                                                                   |
| Touch/keyboard/voice  | `src/renderer/hooks/utils/{useKeyboardVisibility,useLongPress,useSwipeGestures,useVoiceInput}.ts`                                                                               |
| Phone layout gate     | `src/renderer/hooks/ui/useViewportBreakpoint.ts` (`usePhoneLayout`), `src/renderer/index.css` ("Phone layout")                                                                  |
| Phone tab sheet       | `src/renderer/components/TabBar/TabOverlayPortal.tsx`, `src/renderer/components/shared/LongPressable.tsx`                                                                       |
| Phone composer fold   | `src/renderer/components/InputArea/components/PhoneComposerHandle.tsx`                                                                                                          |
| Side panel widths     | `src/renderer/utils/sidePanelWidth.ts` (per-client persistence via `clientViewSettings.ts`, the drawer width variable), `src/renderer/hooks/ui/useResizablePanel.ts` (the drag) |
| Side panel fit        | `src/renderer/utils/sidePanelFit.ts`, `src/renderer/hooks/ui/useSidePanelFit.ts` (one panel at a time when both do not fit)                                                     |
| Side panel swipes     | `src/renderer/hooks/ui/useDrawerSwipes.ts` (edge openers on the shell root, a closer on each panel, in `AppShell.tsx`)                                                          |
| Edge-swipe gate       | `src/renderer/hooks/utils/useEdgeSwipeHandlers.ts` (composed by `useDrawerSwipes`)                                                                                              |
| Swipe-to-dismiss      | `src/renderer/hooks/ui/useLayerSwipeDismiss.ts` (mounted in `LayerStackContext.tsx`)                                                                                            |
| Swipe previous / next | `src/renderer/hooks/ui/useSwipeNavigation.ts` (start guard in `hooks/utils/swipeStartGuard.ts`)                                                                                 |
| Web image route       | `src/main/web-server/routes/imageRoutes.ts`, `src/renderer/utils/sessionImageSrc.ts`, `src/shared/sessionImageRefs.ts`                                                          |
| Terminal touch        | `src/renderer/components/TerminalTouchBar.tsx`, `src/renderer/utils/terminalKeys.ts`                                                                                            |
| PWA assets            | `src/web/public/` (manifest.json, sw.js, icons/)                                                                                                                                |
| PWA registration      | `src/web/utils/serviceWorker.ts`                                                                                                                                                |

---

## Appendix: Legacy Mobile Retirement (historical)

<!-- doc-refs-ignore:start -->

Before Phase 06, the browser interface was a **separate** mobile-optimized React app under `src/web/mobile/` (~39 components) with its own WebSocket/session hooks (`src/web/hooks/useWebSocket.ts`, `useSessions.ts`, ...) and its own Vite bundle (`vite.config.web.mts`, output `dist/web/`). By that point it was already dead: `staticRoutes.ts` served the web-desktop bundle for every SPA route, and the mobile bundle's `index.html` was never served. Its portable hooks had been hoisted into `src/renderer` (Phases 04-05).

Phase 06 retired it in three steps:

1. **Inventory (step 1):** cataloged every reference to the mobile app outside `src/web/`, with a keep/remove verdict (preserved below).
2. **Deletion (step 2):** `git rm -r src/web/mobile`; removed the four orphaned hoisted hooks from `src/web/hooks/`; removed the mobile entry points (`src/web/{App.tsx,main.tsx,index.html,index.ts}`); removed npm scripts `dev:web`/`build:web`, dropped `&& npm run build:web` from `build`, and deleted `vite.config.web.mts`; removed the legacy `dist/web/assets/` static mount. To keep the PWA alive, the asset source was repointed: the web-desktop Vite config gained `publicDir: src/web/public`, and `resolveWebAssetsPath()` now probes `manifest.json` in the web-desktop bundle instead of the retired `dist/web` directory.
3. **Documentation (step 3):** this rewrite.

The leftovers that nothing imported (`src/web/{components,constants,hooks}`, `index.css`, and `utils/{config,cssCustomProperties,index,viewState}.ts`, with their tests) were deleted on 2026-12-28.

### Retirement inventory (references outside `src/web/`)

Compiled 2026-07-03 (step 1). Acted on in step 2.

| Location (file:line)                           | What it is                                            | Verdict                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `package.json` `dev:web`                       | Dev server for the mobile bundle                      | REMOVED                                                                                                    |
| `package.json` `build:web`                     | Production build of the mobile bundle                 | REMOVED                                                                                                    |
| `package.json` `build`                         | Chained `&& npm run build:web`                        | EDITED (dropped)                                                                                           |
| `vite.config.web.mts` (whole file)             | Vite config for the mobile bundle; output `dist/web/` | REMOVED                                                                                                    |
| `WebServer.ts` `dist/web/assets/` mount        | Static mount of the compiled legacy mobile JS/CSS     | REMOVED                                                                                                    |
| `WebServer.ts` icons mount                     | Static mount of the PWA icons                         | KEPT (repointed to web-desktop bundle)                                                                     |
| `WebServer.ts` `resolveWebAssetsPath()`        | PWA asset path resolution                             | REWORKED (probes web-desktop `manifest.json`; dropped the mobile-app `index.html` + `assets/` requirement) |
| `staticRoutes.ts` manifest.json / sw.js routes | PWA routes reading `webAssetsPath`                    | KEPT                                                                                                       |
| `src/__tests__/web/mobile/*` (25 suites)       | Unit tests importing `src/web/mobile/*`               | REMOVED / rewritten                                                                                        |

<!-- doc-refs-ignore:end -->

### Cross-`src/web` keep dependency

`src/web-desktop/bootstrap.ts` imports `registerServiceWorker` from `src/web/utils/serviceWorker.ts`. This is the reason step 2 kept `serviceWorker.ts` (and its transitive dep `logger.ts`). The legacy importers of the same module went away with the mobile app.

## Commonly-reimplemented functions: phone and touch

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Phone and touch (web-desktop)

- **HTTPS on the web interface (its setting, address, and certificate):** `WebHttpsStatus`, `readWebHttpsConfig()`, `toHttpsUrl()` in `src/shared/webHttps.ts`; `loadWebCertificate()` in `src/main/web-server/https-certificate.ts`; `createSelfSignedCertificate()` in `src/main/utils/self-signed-cert.ts`
- **A second port, address or TLS on a Fastify server that already runs:** `openForwardingListener()` in `src/main/utils/forwarding-listener.ts`
- **An HTTP(S) listener with handlers of its own:** `openHttpListener()` in `src/main/utils/forwarding-listener.ts`
- **A port number the user types in Remote Control:** `<PortField>` in `src/renderer/components/RemoteControl/PortField.tsx`
- **A desktop wizard on the web interface (whose it is, and acting on it):** `isMirroredWizard()`, `ownWizardState()` in `src/renderer/utils/wizardMirror.ts`; `controlMirroredWizard()`, `toggleWizardThinking()` in `src/renderer/services/wizardControl.ts`; `WizardRemoteAction` in `src/shared/wizardRemote.ts`
- **The typed WebSocket protocol's version and push frames (`host_capabilities`):** `TYPED_PROTOCOL_VERSION`, `PUSH_FRAME_TYPES`, `PushFrame` in `src/shared/typedProtocol.ts`; `pushFramesFor(client)` in `src/main/web-server/services/broadcastService.ts`
- **Answering a web request that holds no token (one redirect to the website for every path):** `tokenlessPathHook()`, `redirectToWebsite()`, `TOKENLESS_REDIRECT_URL`, `pathOfUrl()`, `isUnderPathPrefix()` in `src/main/web-server/tokenless.ts`.
- **Settling a desktop tab frame (`tabs_changed`) against what a browser user changed:** `reconcileTabInventory(session, frame, { lastFrame, isActiveAgent, heldUnreadTabIds })` in `src/renderer/utils/tabHelpers/inventorySync.ts`.
- **Renaming, starring, or marking an AI tab read / unread from the browser:** `renameTabThroughDesktop()`, `starTabThroughDesktop()`, `markTabUnreadThroughDesktop()` in `src/renderer/services/desktopTabEdit.ts`, only behind `isWebDesktop()`.
- **Whether a surface is on a phone:** `usePhoneLayout()` / `isPhoneLayout()` in `src/renderer/hooks/ui/useViewportBreakpoint.ts` (never `window.innerWidth < 640`)
- **A layout change for a phone only:** the `phone:` Tailwind variant in `tailwind.config.mjs` (`px-6 phone:px-3`, `phone:hidden`)
- **Bringing the Left Bar back from a top row:** `<SidebarOpenerButton>`, `useShowSidebarOpener()` in `src/renderer/components/ui/SidebarOpenerButton.tsx`
- **Jumping to the next or previous unread / draft tab from anywhere in the tree:** `goToUnread()` in `src/renderer/services/unreadNavigation.ts`
- **Touch primitives:** `isCoarsePointer()`, `triggerHaptic()`, `supportsHaptics()`, `HAPTIC_PATTERNS`, `GESTURE_THRESHOLDS`, `MIN_TOUCH_TARGET` in `src/renderer/utils/touch.ts`
- **Opening a surface with its text field focused and the iOS keyboard up:** `openWithSoftKeyboard(open)`, `softKeyboardHeight()` in `src/renderer/utils/softKeyboard.ts`; the command palette through `openCommandPalette()` in `src/renderer/services/commandPalette.ts`
- **Opening Quick Chat (window or browser), and showing a tab that may be hidden:** `openQuickChat()` in `src/renderer/services/openQuickChat.ts`, `showAgentTab(agentId, tabId)` in `src/renderer/services/showAgentTab.ts`
- **Long-press gesture:** `useLongPress()` in `src/renderer/hooks/utils/useLongPress.ts` (never `setTimeout` + `touchmove`)
- **A finger on a surface the browser cannot scroll (tap or pan):** `createTouchPan()` in `src/renderer/utils/touchPan.ts`
- **Whether a browser tab is in Design Mode (toggle, arming, hand-off of a pick):** `useBrowserDesignMode()` in `src/renderer/hooks/ui/useBrowserDesignMode.ts`
- **Placing a streamed frame in a tab of another shape:** `computeStreamedFrameBox()` in `src/renderer/utils/browserViewport.ts`
- **Scroll steps over a slow link (added up while one is in flight):** `createScrollBatcher()` in `src/renderer/utils/scrollBatcher.ts`
- **Double and triple clicks from pointer events:** `createClickCounter()` in `src/renderer/utils/clickCounter.ts`
- **Editing an agent's env vars from a browser:** `listAgentEnvVars()`, `diffAgentEnvVarDraft()`, `applyAgentEnvVarChanges()` in `src/shared/agentEnvVarEdit.ts`
- **A bottom sheet on a phone:** `<PhoneBottomSheet>` in `src/renderer/components/ui/PhoneBottomSheet.tsx`
- **Rows inside a `PhoneBottomSheet`:** `PhoneSheetSection`, `PhoneSheetOptionRow`, `PhoneSheetActionRow`, `PhoneSheetSwitchRow`, `PhoneSheetButtonRow` in `src/renderer/components/ui/PhoneSheetRows.tsx`
- **A tab chip's action menu shell:** `<TabOverlayPortal>` in `src/renderer/components/TabBar/TabOverlayPortal.tsx`
- **The file preview toolbar on a phone:** `<FilePreviewActionsSheet>` in `src/renderer/components/FilePreview/FilePreviewActionsSheet.tsx`
- **Every composer setting on a phone:** `<ComposerOptionsSheet>` in `src/renderer/components/InputArea/components/ComposerOptionsSheet.tsx`
- **A keyboard-only hint (chord badge, keycap, arrow-key legend):** put `data-shortcut-hint` on it; one rule in `src/renderer/index.css` hides it on a phone (never gate it on `usePhoneLayout()` in JSX)
- **A control whose only pointer path is a double-click:** give it a single-tap path under `isCoarsePointer()`; iOS never dispatches `dblclick`
- **A tab chip on a phone:** mark the label `data-tab-label` and the close button `data-tab-close`; the phone rules key on those attributes
- **A modal that fills a phone:** nothing to write: pass a `resizeKey` and the phone stylesheet makes the modal full-screen
- **Swipe down to close a modal on a phone:** `useLayerSwipeDismiss()` in `src/renderer/hooks/ui/useLayerSwipeDismiss.ts`; a panning surface opts out with `data-no-swipe-dismiss`
- **Opening and closing the side panels with a finger (every width):** `useDrawerSwipes()` in `src/renderer/hooks/ui/useDrawerSwipes.ts`; start guards `SWIPE_START_IGNORED_SELECTOR`, `swipeWouldScroll()` in `src/renderer/utils/touch.ts`
- **Where a per-screen layout setting is remembered (modal sizes, textarea heights, floating player rect, Concerto stage position, side panel widths):** `persistClientViewSetting()`, `readClientViewSetting()`, `CLIENT_VIEW_SETTING_KEYS`, `isOtherClientViewSetting()` in `src/renderer/utils/clientViewSettings.ts`.
- **Where a side panel width is remembered (per client, never synced):** `persistSidePanelWidth()`, `readPersistedSidePanelWidth()`, `SIDE_PANEL_WIDTH_CSS_VAR` in `src/renderer/utils/sidePanelWidth.ts`.
- **Whether both side panels fit as columns:** `sidePanelsFit()`, `MAIN_PANEL_MIN_WIDTH` in `src/renderer/utils/sidePanelFit.ts`, enforced by `useSidePanelFit()` in `src/renderer/hooks/ui/useSidePanelFit.ts`.
- **Swipe to the previous / next item:** `useSwipeNavigation({ onPrevious, onNext })` in `src/renderer/hooks/ui/useSwipeNavigation.ts`, over the shared start guard `canStartHorizontalSwipe()` / `guardSwipeStart()` in `src/renderer/hooks/utils/swipeStartGuard.ts`.
- **Clearing the iOS status bar in a home-screen web app:** `--maestro-top-inset` and `--maestro-viewport-height` in `src/renderer/index.css`, fed by `installStandaloneStatusBarInset()` in `src/renderer/utils/standaloneStatusBar.ts`
