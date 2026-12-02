# CLAUDE-PLUGINS.md

Architectural reference for **Maestro Plugins** - the third-party extension system whose pure contracts live in `src/shared/plugins/` and whose main-process runtime lives in `src/main/plugins/`. For the practical authoring guide (how to write a plugin, full manifest reference, worked examples), see [docs/agent-guides/PLUGIN-DEVELOPMENT.md](docs/agent-guides/PLUGIN-DEVELOPMENT.md). This doc is the **why** and the **gotchas** - read it before changing anything in `src/main/plugins/` or `src/shared/plugins/`.

## 30-second mental model

A plugin is one folder under `<userData>/plugins/` containing a `plugin.json` manifest. Plugins come in three trust tiers: tier 0 is data-only (declarative contributions, no code), tier 1 runs sandboxed code, tier 2 adds sandboxed UI. The whole feature is behind the `plugins` Encore flag (off by default). At startup the `PluginManager` discovers folders, validates each manifest, checks host-API compatibility and signature, and applies a persisted enable toggle. Tier 0 contributions (themes, icon packs, prompts, settings, command macros, cue triggers, host views, groupings) feed host registries directly. A tier-1 plugin stays disabled until the user enables it and consents to its capabilities; on enable, the `PluginSandboxHost` forks one Electron `utilityProcess` per plugin and runs the plugin's `entry` code in a `vm` context - but ONLY when its signature is `trusted`; unsigned and untrusted plugins never run code and only supply declarative contributions. Every host call the plugin makes is an RPC that the `PermissionBroker` authorizes (default deny) before a host handler executes it. UI panels render in an isolated Electron `<webview>` guest (per-plugin in-memory session) whose only channel out is a single narrow `postMessage` bridge.

## Status / gating

- Entire system is gated on `encoreFeatures.plugins === true` (off by default), re-read per call.
- Every `plugins:*` IPC channel throws the sentinel `'PluginsDisabled'` when the flag is off, so the renderer can distinguish "feature off" from "no plugins installed". The gate runs OUTSIDE `withIpcErrorLogging` so the sentinel is not logged as a real failure. One deliberate exception: `plugins:first-party-set-enabled` is NOT gated, because first-party Encore tiles render even when the community-plugin subsystem is off.
- `PluginManager.getActiveRecords()`, `getContributions()`, and `getAgentRegistry()` all return empty when the flag is off, regardless of what is on disk.
- `HOST_API_VERSION = '1.32.0'` (`src/shared/plugins/host-api.ts`) is the single source of truth for the host surface version.

## File map

Pure, bundle-safe contracts (no Electron, no fs) in `src/shared/plugins/`:

| File                                                                                                   | Owns                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-manifest.ts`                                                                                   | `PluginManifest`, `PluginTier`, `PLUGIN_ID_PATTERN`, `validatePluginManifest`, entry-traversal guard                                        |
| `permissions.ts`                                                                                       | `PluginCapability`, `PLUGIN_CAPABILITIES`, risk/scope maps, `PermissionRequest`/`PermissionGrant`, `isPermitted` (the default-deny matcher) |
| `contributions.ts`                                                                                     | every contribution interface, host-view block-size contract, `collectContributions`, `aggregateContributions` (built-in-wins merge)         |
| `events.ts`                                                                                            | `PLUGIN_EVENT_TOPICS`, `PluginEventPayloads` (metadata only)                                                                                |
| `host-api.ts`                                                                                          | `HOST_API_VERSION`, `isHostApiCompatible` (semver gate)                                                                                     |
| `rpc-protocol.ts`                                                                                      | `HOST_API` method->capability table, `HostRequest`/`HostResponse`/`HostControlMessage`, `extractTarget`                                     |
| `signing.ts`                                                                                           | `SIGNATURE_FILENAME`, `SignatureStatus`, canonical signing payload                                                                          |
| `capability-policy.ts`                                                                                 | cross-capability rules (`transcripts:read` + egress mutual-exclusion)                                                                       |
| `contribution-registry.ts`, `plugin-registry.ts`, `agent-registry.ts`, `storage.ts`, `theme-bridge.ts` | registry merge + record/storage shapes                                                                                                      |

Main-process runtime in `src/main/plugins/`:

| File                                                                | Role                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-manager.ts`                                                 | discovery, validation, enable toggle, install/uninstall, sandbox reconcile, panel-html read                                                                                                                         |
| `plugin-sandbox-host.ts`                                            | forks one `utilityProcess` per tier-1 plugin; the only path a child affects the host; caps/limits                                                                                                                   |
| `plugin-sandbox-entry.ts`                                           | runs inside the child; `vm` bootstrap + `buildSdk` (the `maestro` SDK)                                                                                                                                              |
| `plugin-host-handlers.ts`                                           | brokered RPC implementations (fs/net/settings/sessions/storage/events/...)                                                                                                                                          |
| `permission-broker.ts`                                              | default-deny authorization gate; re-authorizes resolved fs paths                                                                                                                                                    |
| `net-egress-guard.ts`                                               | SSRF / DNS-rebind guard for `net:fetch`                                                                                                                                                                             |
| `plugin-kv-store.ts`                                                | per-plugin private key-value store                                                                                                                                                                                  |
| `plugin-session-lifecycle.ts`                                       | main-registered session create/delete adapter; duplicate IDs fail before writes; durable creation proof is consumed by the first native owner snapshot                                                              |
| `plugin-event-bus.ts`                                               | host->plugin event delivery, re-authorized per delivery; payloads capped at `MAX_PAYLOAD_KEYS = 32` / `MAX_PAYLOAD_BYTES = 8192`                                                                                    |
| `action-guard.ts`, `plugin-scheduler-host.ts`                       | write-verb rate/concurrency guard; supervised cue-trigger scheduler (polls every 30s, `DEFAULT_POLL_MS`; dispatch risk gate in `src/shared/plugins/plugin-dispatch-gate.ts`)                                        |
| `plugin-signature.ts`, `plugin-store-main.ts`                       | ed25519 verify; plain-JSON enable toggle and `pluginsDir()`. Its grants are only a FALLBACK - live grants come from the sealed ledger below                                                                         |
| `authorization-ledger.ts`, `consent-minter.ts`, `consent-window.ts` | sealed `AuthorizationStore` grant ledger (epoch bump, anti-rollback, tombstones); one-time-nonce consent minter; host-owned consent window (`src/main/consent/consent.html`, preload `src/main/preload/consent.ts`) |
| `plugin-identity.ts`                                                | binds a grant to the plugin's content digest + signing identity; `refresh()` force-disables a code plugin whose files no longer match                                                                               |
| `plugin-panel-host.ts`                                              | panel render host: per-plugin session hardening, `plugin-panel://` protocol, egress/nav denial                                                                                                                      |

Other subsystems in `src/main/plugins/` (one line each):

- `first-party-bridge.ts` drives the lifecycle of the first-party Encore plugins declared in `src/shared/plugins/first-party.ts` (`FIRST_PARTY_PLUGINS`, ids `com.maestro.*`).
- `bundled-plugins.ts` seeds plugins shipped in `extraResources` into `pluginsDir()` at startup, only when they verify `trusted` against `MAESTRO_PUBLISHER_KEYS` (`src/shared/plugins/publisher-keys.ts`, currently empty) plus the user's `pluginTrustedKeys` setting.
- `plugin-background-supervisor.ts` supervises `background:service` workers: `MAX_RESTARTS = 5`, backoff 1s-30s, `MAX_SERVICES_PER_PLUGIN = 16`.
- `spawn-binary-registry.ts` holds the host-blessed binaries `process:spawn` selects by NAME (never a path, shell, or interpreter).
- `run-ui-command.ts` implements `ui.runCommand` by round-tripping `plugins:run-ui-command` to the renderer.
- `plugin-host-view-registry.ts` / `plugin-host-view-forwarder.ts` own host-view data; `plugin-grouping-registry.ts` owns grouping snapshots (`plugins:groupings-changed`).
- `plugin-manager-singleton.ts` exposes the one process-wide `PluginManager`.
- MCP exposure of `tools` contributions: `src/shared/plugins/mcp-agent-config.ts` + `mcp-protocol.ts`.

IPC at `src/main/ipc/handlers/plugins.ts`; preloads `src/main/preload/{plugins,plugin-panel,consent}.ts`. Renderer: `src/renderer/components/plugins/{PluginPanelFrame,PluginPanelSlot,PluginUiItemsSlot}.tsx`, the Extensions UI in `src/renderer/components/Settings/Extensions/*` (`ExtensionsView`, `ExtensionDetails`, `useExtensions`, `AgentDispatchAllowlist`; mounted from `Settings/tabs/EncoreTab/EncoreTab.tsx`), `Settings/PluginActivityView.tsx`, `Settings/PluginPanelHost.tsx`, and `src/renderer/hooks/usePluginContributions.ts`. `Settings/PluginsPanel.tsx` is orphaned (only its test imports it); there is no `PluginConsentDialog` - consent is a host-owned window.

## Tiers

`PluginTier` is `0 | 1 | 2` (`plugin-manifest.ts`).

- **Tier 0 - data only.** Declarative contributions, NO code. `entry` is forbidden and the manifest may not request `permissions` (`plugin-manifest.ts`). Lowest risk. Auto-enables on discovery.
- **Tier 1 - sandboxed compute.** Runs `entry` code in an isolated `utilityProcess` behind the permission broker. `entry` is required.
- **Tier 2 - UI contributions.** Sandboxed panels / modals / commands. Also a code tier (`tier >= 1`), so `entry` is required.

Loadability is gated by `isHostApiCompatible(minHostApi, hostVersion)`: the function treats an absent `minHostApi` as compatible, but `validatePluginManifest` rejects a manifest without `maestro.minHostApi`, so in practice it is always present; invalid semver is NOT compatible; the major must match exactly; within a major the host must be `>=` the declared minimum.

## Lifecycle (`plugin-manager.ts`)

```
discover folders under pluginsDir()
  -> read + validate plugin.json (validatePluginManifest)
  -> host-API compat check (isHostApiCompatible)
  -> signature verify (verifyPluginSignature)
  -> apply persisted enable toggle
       (tier 0 auto-enables on first discovery; tier >= 1 stays DISABLED
        until the user enables = consents; a stored toggle always wins)
  -> ledger identity gate (deps.verifyRecord): a code plugin whose content
     digest no longer matches its consented grant is force-DISABLED
  -> reconcileSandboxes(): start runnable tier-1 children, stop the rest,
     restart a running child whose directory fingerprint changed
```

- `refresh()` rebuilds the registry from disk, reconciles sandboxes, and fires `onChange` (-> `plugins:changed`). It is not the only path: `setEnabled()` also reconciles and fires `onChange`, `uninstall()` fires `onChange`, and the hot-reload watcher (`startWatching`, `HOT_RELOAD_DEBOUNCE_MS = 150`) triggers a refresh whenever plugin files change. Manual installs/removes are picked up the same way.
- `isRunnable(record)` = `enabled && loadStatus === 'ok' && manifest && tier >= 1 && entry && signature.status === 'trusted'`. Only `trusted` code ever runs; `unsigned` and `untrusted` plugins supply declarative contributions only, and `getActiveRecords()` drops only `invalid` (tampered) records.
- `install(sourcePath)` accepts a source folder or a packed `.tgz` / `.tar.gz` archive (`src/shared/plugins/plugin-archive.ts` extracts to staging and rejects traversal/link entries first), then copies into `pluginsDir()/<id>`, rejecting an invalid manifest, an id collision, or any symlink in the tree (a symlink could escape the plugin dir).
- `update(sourceDir)` replaces an ALREADY-INSTALLED id only, requires a strictly greater semver, stops the sandbox, and swaps the tree atomically (staged inside the plugins dir, old dir restored on failure). Trust is not carried forward: the new bytes are re-verified.
- `uninstall(id)` stops the sandbox, removes the dir (only inside `pluginsDir()`), then purges what the plugin owns: enable toggle (`forgetPlugin`), fallback-store grants (`forgetGrants`), and via `purgePluginData` its KV store, `plugins.<id>.*` settings, live event subscriptions, and host views; the `index.ts` wiring also clears the grouping registry and the background supervisor, and the IPC handler writes a ledger tombstone (`authStore.uninstall`) so a restored folder cannot silently re-enable. Known gap: the `storage:sql` database at `<userData>/plugin-data/sql/<id>/storage.sqlite` is NOT removed.

## Tier-1 runtime: sandbox + broker + handlers

```
plugin entry code (vm context, child utilityProcess)
   | maestro.<area>.<method>(...)        the frozen SDK from buildSdk()
   v
HostRequest { id, method, params }  ---postMessage--->  PluginSandboxHost (main)
                                                          | validate method + shape, cap size
                                                          v
                                              PermissionBroker.authorize()   default DENY
                                                          | allowed?
                                                          v
                                              host handler (plugin-host-handlers.ts)
                                                          | result / error
                                                          v
HostResponse { id, ok, result?, error? } <---postMessage---
```

- **Sandbox host (`plugin-sandbox-host.ts`).** One `utilityProcess` per running tier-1 plugin (process + crash isolation). It treats the child as hostile: validates the method against `HOST_METHODS`, caps a single message at `MAX_MESSAGE_BYTES = 1_000_000` (1 MB), enforces `MAX_IN_FLIGHT = 32` concurrent calls and a sliding window of `RATE_MAX_PER_WINDOW = 200` per `RATE_WINDOW_MS = 1000`, and never evaluates anything the child sends. Teardown sends a `shutdown` control message then hard-kills after `SHUTDOWN_GRACE_MS = 2000`.
- **The SDK (`plugin-sandbox-entry.ts` `buildSdk`).** A frozen object; every method is a thin broker-gated RPC (`hostCall`). There is no direct host access. Method->capability mapping is the data-driven `HOST_API` table in `rpc-protocol.ts`; the broker reads `HOST_METHOD_CAPABILITY` from it.
- **Broker (`permission-broker.ts`).** Resolves the required capability and the call's target (`extractTarget`), then checks live grants with `isPermitted`. It does NOT execute - the sandbox host runs the handler only after `authorize` returns allowed. Grants are re-read each call via `getGrants` so a revoke takes effect immediately. Authorization is separate from execution so the gate is unit-testable without Electron or fs.
- **Handlers (`plugin-host-handlers.ts`).** The real implementations. Highlights:
  - `fs.read` / `fs.write`: resolve the symlink-real path, then RE-authorize it against the broker (`authorizeRealPath`) so a symlink inside a granted scope cannot escape, and the userData/config tree (`protectedPaths`) is denied even under a broad grant. The broker compares the target and each protected folder as canonical paths (`..` collapsed, symlinks followed, case folded on macOS and Windows), so `.../MAESTRO/...` on APFS is the data folder too. Caps: `MAX_READ_BYTES = 10_000_000`; writes run under the `ActionGuard`.
  - `net.fetch`: `EgressGuard.assertUrlAllowed` blocks loopback / link-local / RFC1918 / cloud-metadata (169.254.169.254) / the app's own loopback port BEFORE any socket opens; fails closed if the connection-pinning dispatcher is unavailable; forces `redirect: 'error'` so a 3xx cannot be followed to a non-granted host; caps the body at `MAX_FETCH_BYTES = 5_000_000`. Returns `{ status, statusText, headers, body }`.
  - `settings.get`: denies secret-looking keys (`SECRET_KEY_PATTERN`), the `encoreFeatures` gate, and any `plugins.<other>.*` namespace that is not the caller's own.
  - `settings.set`: only `plugins.<id>.*` keys; same secret/proto/gate guards; value must be JSON-storable and `<= MAX_SETTINGS_VALUE_BYTES = 64 * 1024`.
  - `sessions.list` / `sessions.get`: projected through `toSessionMetadata` - metadata only, never transcript/prompt text.
  - `sessions.focus`: navigation only, gated by the narrow `sessions:focus` capability (NOT `tabs:manage`, which also carries create/close). Closed `{ sessionId, tabId? }` schema, `assertBrokerAllowed`, unknown sessionId throws. Implemented main-side like `pluginTabsFocus`: both verbs share `pluginAiFocusFields()` (`index.ts`), the main-side mirror of the renderer's `aiTabFocusFields()`, so the jump lands on the AI tab and nulls `activeGroupId` (a focused tiled group would otherwise keep owning the panel). No `tabId` -> the session's current AI tab, else its first; an explicit `tabId` that is not one of THAT session's AI tabs is rejected.
  - `transcripts.read`: PROJECTED session content - the caller declares which fields it needs and only allowlisted fields are returned (projection, not redaction). Resolves the session's REAL `projectPath` and RE-authorizes against it (the caller-claimed path is only a broker hint), refuses an untrusted plugin that also holds `net:fetch`/`net:connect`/`process:spawn` (the exfiltration combination), runs under the `ActionGuard` (high-risk rate/concurrency cap), and writes a per-read audit line. The metadata-only event bus is untouched.
  - `storage.*`: per-plugin KV via `kvStore` (values are strings).
  - `events.subscribe` / `unsubscribe`: filtered to the fixed `PLUGIN_EVENT_TOPICS` catalog. Includes `tool.executed`, a metadata-only tool-lifecycle event (tool name + timing, never arguments or results), and `session.activated` `{ sessionId, tabId? }`, emitted from the `sessions:setActiveSessionId` handler with its own 100ms trailing debounce (separate from that handler's 400ms disk-write debounce) and skipped when the focused session did not actually change.
  - `agents.dispatch` and `process.spawn`: LIVE but fully gated. Each registers only when `deps.dispatch` / `deps.spawn` are injected (both are wired in `index.ts`). Every call runs the gate stack: allowlist-scope grant (`assertBrokerAllowed`), trusted signature (`assertTrustedActVerb`), Pianola risk ceiling (`assertLowOrMediumRisk`), a closed input schema, and the `ActionGuard` rate/concurrency cap. `agents.dispatch` ADDITIONALLY requires the separate unattended consent (see below) because plugin-initiated dispatch is never user-present.
  - `net.connect` / `net.send` / `net.close`: LIVE, trusted-only persistent outbound WebSocket. Registers only when `deps.netConnect` is injected. `wss:` only; the connect is pinned through the same `EgressGuard` lookup as `net.fetch` (loopback / RFC1918 / link-local / metadata blocked); caps at `MAX_SOCKETS_PER_PLUGIN = 4` per plugin and `MAX_FRAME_BYTES = 64 KB` per frame in both directions; `send`/`close` re-authorize the still-held host grant on every call so a mid-stream revoke denies the next call. The host owns the real socket; the plugin gets a `socketId` handle and receives frames as `net.connect:<socketId>` topic events (via `pushEvent`, not the `PLUGIN_EVENT_TOPICS` catalog). Sockets are force-closed on disable / crash / uninstall.
  - `ui.panelPost`: requires `ui:panel` and targets ONLY one of the plugin's own declared panels (own-panels-only); JSON-only payload capped at `MAX_PANEL_POST_BYTES = 64 KB`; delivered to the panel page as a `maestro:panelData` window message. One-way push - there is no reply channel back to the sandbox.
  - `ui.openPanel` / `ui.closePanel` / `ui.togglePanel`: requires `ui:panel` (no new consent); built by one shared factory and resolved through the SAME `deps.getPanel` lookup `ui.panelPost` uses, so a plugin can only summon its OWN panels. `ui.openPanel` also opens own `settings` cards (Host API 1.23.0); close/toggle stay modal-only. Other docked placements are rejected. Registered only when `deps.panelVisibility` is wired (fail closed). Main broadcasts `plugins:panel-visibility` `{ pluginId, panelId, action }`; the renderer's App-level `PluginModalPanelMount` drives the `uiStore.openPluginPanelId` field (transient, namespaced `<pluginId>/<panelId>`), and `close` only closes when that exact panel is the open one.

  **Relay conversations.** `agents.send` from the exact trusted `sh.maestro.relay` sandbox signed by the pinned Relay publisher (`src/shared/plugins/relay-identity.ts`) is a normal user conversation transport: it preserves the full prompt and existing headless agent execution configuration without a free-text topic risk veto. Exact-agent grants, trusted signature, separate unattended consent, provider-session ownership, cancellation/progress and ActionGuard still apply. No plugin opts can select this policy. Other plugin sends, `agents.dispatch` (including Relay), scheduler, Pianola and `process.spawn` keep their risk ceiling. The exact declared `sh.maestro.relay/send` MCP reply tool likewise carries conversational text only with a valid host-issued caller proof and live trusted Relay identity; Relay still authorizes the sender, bound guild/channel/thread and outbound policy before brokered network delivery. See [the Relay conversation boundary](docs/agent-guides/RELAY-HOST-CONTRACT.md#conversation-transport-boundary).

  **Risk rejection is not a review queue.** Automatic paths still return the legacy error string `high-risk prompt: auto-dispatch blocked, surfaced for review` for compatibility with Relay's existing exact error mapping. This does not create a pending approval. Only the scheduler explicitly notifies on a blocked verdict; that toast is not an approval control.

  **Direct dispatch requires unattended consent.** The `agents.dispatch` handler additionally calls the injected `dispatchUnattendedAllowed(pluginId, agentId)` predicate (wired in `index.ts` to `isPermittedUnattended(grantsOf(pluginId), 'agents:dispatch', agentId)`) and denies the call unless the plugin holds the separate, revocable UNATTENDED grant on top of the interactive `agents:dispatch` allowlist grant. The time-based scheduler (`PluginSchedulerHost`) enforces the same unattended check independently and calls the dispatch SINK directly, so it is unaffected by this handler.

## Capabilities

`PLUGIN_CAPABILITIES` (`permissions.ts`), with risk and scope kind:

| Capability            | Risk   | Scope     | Notes                                                                                                                                                                                                                                  |
| --------------------- | ------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fs:read`             | medium | path      | re-authorized against symlink-real path                                                                                                                                                                                                |
| `fs:write`            | high   | path      | re-authorized; runs under ActionGuard                                                                                                                                                                                                  |
| `net:fetch`           | medium | host      | egress-guarded (SSRF/rebind)                                                                                                                                                                                                           |
| `net:connect`         | high   | host      | persistent outbound `wss://` socket, egress-guarded + connect-pinned, trusted-only, capped (4 sockets / 64 KB frame); frames delivered as `net.connect:<id>` events; an egress capability for the `transcripts:read` exfiltration rule |
| `agents:read`         | low    | none      | list/read agent metadata                                                                                                                                                                                                               |
| `agents:dispatch`     | high   | allowlist | LIVE, fully gated: allowlist grant (exact agent ids) + trusted signature + Pianola risk + ActionGuard + closed schema. Direct plugin dispatch ALSO needs unattended consent                                                            |
| `notifications:toast` | low    | none      | raise a toast                                                                                                                                                                                                                          |
| `settings:read`       | low    | none      | non-secret app settings; not the feature gate, not a peer plugin's namespace                                                                                                                                                           |
| `settings:write`      | low    | none      | ONLY `plugins.<id>.*` keys                                                                                                                                                                                                             |
| `sessions:read`       | medium | none      | METADATA only, never transcript text                                                                                                                                                                                                   |
| `sessions:create`     | high   | none      | create an agent                                                                                                                                                                                                                        |
| `sessions:write`      | high   | none      | modify an existing agent                                                                                                                                                                                                               |
| `sessions:focus`      | low    | none      | navigation only: switch to an EXISTING session and land on its AI tab; no tab create/close power (deliberately not `tabs:manage`)                                                                                                      |
| `history:read`        | medium | none      | read history entries                                                                                                                                                                                                                   |
| `transcripts:read`    | high   | path      | PROJECTED session content; project-scoped, re-authorized on the resolved path; refused with egress unless trusted; ActionGuard-bounded; audited                                                                                        |
| `transcripts:write`   | high   | path      | append to a transcript; project-scoped like `transcripts:read`                                                                                                                                                                         |
| `storage:read`        | low    | none      | own KV                                                                                                                                                                                                                                 |
| `storage:write`       | low    | none      | own KV                                                                                                                                                                                                                                 |
| `storage:sql`         | medium | none      | own SQLite db under `<userData>/plugin-data/sql/<id>/`                                                                                                                                                                                 |
| `fs:watch`            | medium | path      | watch a granted directory                                                                                                                                                                                                              |
| `ui:command`          | low    | none      | invoke a registered palette command                                                                                                                                                                                                    |
| `tabs:manage`         | medium | none      | create/close/focus tabs                                                                                                                                                                                                                |
| `events:subscribe`    | medium | none      | metadata-only topics                                                                                                                                                                                                                   |
| `shell:openExternal`  | high   | host      | open a URL with the OS, host-scoped; a `file:` URL needs a `file:` scope (`file:///abs/dir`, or `file:` for all local files) and opens via `openLocalPath()` (an app, script or installer is revealed, never run)                      |
| `process:spawn`       | high   | allowlist | LIVE, fully gated: allowlist grant (exact host-blessed binary names, `spawn-binary-registry.ts`) + trusted signature + Pianola risk + ActionGuard + closed schema                                                                      |
| `decisions:write`     | high   | none      | write cadenza decisions                                                                                                                                                                                                                |
| `power:preventSleep`  | medium | none      | hold a power-save blocker                                                                                                                                                                                                              |
| `background:service`  | high   | none      | long-running supervised worker (`plugin-background-supervisor.ts`)                                                                                                                                                                     |
| `ui:contribute`       | medium | none      | gates declarative `uiItems` in approved host-owned surfaces; every surface uses this same capability                                                                                                                                   |
| `ui:panel`            | medium | none      | gates sandboxed `panels` in approved Maestro regions                                                                                                                                                                                   |
| `ui:hostView`         | medium | none      | drives brokered updates/removals of the plugin's declared native BlockView data; no plugin renderer runs                                                                                                                               |
| `ui:grouping`         | low    | none      | publish virtual session grouping snapshots (presentation only)                                                                                                                                                                         |
| `ui:render-unsafe`    | high   | none      | high-trust custom UI only in host-approved, non-protected regions; never a trusted-chrome bypass                                                                                                                                       |

`PermissionRequest = { capability, scope?, reason? }`. Scopes narrow `fs:read` / `fs:write` / `fs:watch` (a directory), `net:fetch` / `net:connect` / `shell:openExternal` (a host; `shell:openExternal` also takes a `file:` URL, the only scope that covers a local file, which neither the broad form nor a host scope does), and `transcripts:read` / `transcripts:write` (a project path); an absent scope means the broad form (the consent UI must present it as such). For the `allowlist` capabilities (`agents:dispatch`, `process:spawn`) the scope is a comma-separated list of exact names and is REQUIRED - an unscoped request or grant is a wildcard and is denied. The user grants a subset through the host-owned consent window: `plugins:request-consent` issues a one-time nonce (`ConsentMinter`), `plugins:confirm-consent` must echo it, high-risk act verbs arrive in a separate `approvedHighRisk` list and unattended consent in its own `unattended` list, and the result is minted into the sealed `AuthorizationStore` ledger (`authorization-ledger.ts`).

## Contributions + registry merge

`collectContributions` validates one plugin's `contributes.*`; `aggregateContributions` merges across active plugins. Rules:

- Every contributed id is namespaced `<pluginId>/<localId>`. The manifest author writes the bare local `id`; the loader stores both `localId` and the namespaced `id`.
- Invalid individual items are dropped with a recorded error rather than failing the whole plugin (a typo in one theme must not hide good prompts).
- On a namespaced-id collision the first wins (defended even though ids are plugin-scoped). For runtime agents, built-in agents always win, so a plugin can never shadow a first-party agent.
- Contribution types: `themes`, `iconPacks`, `prompts`, `settings`, `commandMacros`, `cueTriggers` (tier 0); `commands`, `panels`, `agents`, `tools`, `keybindings` (tier 1). `cueTriggers` with `action: 'notify'` run on tier 0; `action: 'dispatch'` is risk-gated (the Pianola risk engine) and surfaced to the user, never auto-fired when high-risk. A `tools` contribution is invokable with a result via the brokered `plugins:invoke-tool` round-trip, and (when `plugins` is on) is exposed to a spawned agent's model over MCP via `maestro-cli mcp serve` (claude/codex auto-injected, others best-guess), each model call risk-gated. A `panels` contribution declares a `PanelPlacement` of `modal | left | right | main | settings` (rendered by `PluginPanelSlot.tsx`; `uiItems` by `PluginUiItemsSlot.tsx`) and carries an optional `size?: 'default' | 'full'` (`modal` placement only, parsed leniently: absent -> `default` silently, invalid -> manifest error plus `default`, panel never dropped), where `full` renders edge-to-edge overlay chrome. A `keybindings` contribution's `command` must be a plugin-local id. Registering `agents`/`keybindings` does NOT by itself wire spawning / chord-binding - each is a separate step.
- `iconPacks` is a tier-0 contribution: the host validates SVG path data and hex colors, namespaces pack entries, and renders paths only through host-owned SVG markup in the group appearance picker.
- `themes` colors reach `<style>` blocks as CSS text, so every value must pass `isStrictCssColor()` (`src/shared/cssColor.ts`). `parseTheme()` drops a failing value with an error (the key keeps the base palette color, the theme stays) and `pluginThemeToTheme()` (`theme-bridge.ts`) checks again in the renderer. Extend the grammar only with exact forms, never with a loose pattern: a theme value must not be able to end its declaration.

- `hostViews` are data-only contributions available to tier-0 and tier-1 plugins: `{ id, surface: 'movement' | 'cadenza', title, description?, blocks? }`. `blocks` is an optional BlockView block array, serialized UTF-8 is capped at 1,000,000 bytes, and the host renderer - not plugin code - draws it. Tier-1 runtime update/remove RPCs require `ui:hostView`, resolve only an already-declared local id, retain its title/surface, and reject cadenza decision/options or agent-routing payloads.

- `uiItems` (tier 1) are declarative host-rendered controls gated by `ui:contribute`: `status-bar`, `menu`, `sidebar`, `activity-bar`, `toolbar`, `tabBar`, `sessionRowBadge`, `groupHeaderBadge`, `settingsSection`, `rightPanelTab`, `contextMenuItem`, and `emptyState`. Their `command` is plugin-local; content is only label/icon/tooltip data, never raw markup.

### Trusted chrome (never plugin-accessible)

`PROTECTED_UI_SURFACES` is an explicit denylist enforced while contributions are collected and again during aggregation; every `PluginUiItemsSlot` repeats the positive-allowlist check at the render boundary. Plugins must never target, nest into, replace, or visually occlude: (1) plugin management and enable/disable controls, (2) permission or consent dialogs, (3) uninstall or grant/revoke flows, or (4) security indicators, including SSH status, permission mode, and agent identity. Those semantic zones are deliberately absent from `PluginUiSurface`. `ui:render-unsafe` is subject to the same guard and does not unlock `ui:contribute` or `ui:panel`.

## IPC surface (`src/main/ipc/handlers/plugins.ts`)

Channels (all gated on `encoreFeatures.plugins` except `plugins:first-party-set-enabled`):

`plugins:list`, `plugins:set-enabled`, `plugins:install`, `plugins:update`, `plugins:uninstall`, `plugins:contributions`, `plugins:get-grants`, `plugins:revoke-grants`, `plugins:invoke-command`, `plugins:invoke-tool`, `plugins:get-activity`, `plugins:get-groupings`, `plugins:first-party-set-enabled`. Registered in `src/main/index.ts` instead (trusted main renderer + Encore flag): `plugins:request-consent`, `plugins:confirm-consent`, `plugins:cancel-consent`, `plugins:set-agent-allowlist`. Main->renderer pushes: `plugins:changed`, `plugins:panel-visibility`, `plugins:panel-data`, `plugins:groupings-changed`, `plugins:run-ui-command`. (Panel documents are NOT read over IPC - the render host serves them over the per-plugin `plugin-panel://` protocol; see below.)

- **Pure-reads invariant.** `plugins:list` and `plugins:contributions` MUST NOT call `refresh()`. `refresh()` reconciles sandboxes and fires `onChange` -> `plugins:changed` -> renderer re-fetch -> read again, an infinite IPC loop that freezes the app. Discovery happens at startup and on mutations only.
- **Consent (`plugins:request-consent` / `plugins:confirm-consent` / `plugins:cancel-consent`).** Consent is a host-owned window (`consent-window.ts`, `src/main/consent/consent.html`, preload `src/main/preload/consent.ts`), never a renderer dialog. `request-consent` mints a one-time, short-lived nonce (`ConsentMinter`); `confirm-consent` must echo it and may approve only a SUBSET of the manifest's requests, with high-risk act verbs in a separate `approvedHighRisk` list and unattended consent in its own `unattended` list, so an over-broad grant can never be smuggled in. Grants are minted into the sealed `AuthorizationStore` ledger, which is the live grant source for `get-grants`, `set-enabled` (a tier>=1 plugin can only be enabled once it holds a ledger grant), and the broker. `plugins:revoke-grants` revokes in the ledger.
- **Host-managed dispatch allow list (`plugins:set-agent-allowlist`, issue #1250).** `agents:dispatch` uses an allowlist scope naming the exact agent ids a plugin may target. The manifest declares the CAPABILITY; the USER owns the SCOPE. This channel is registered in `index.ts` (gated on the trusted main renderer + Encore flag, NOT this module, like `plugins:request-consent`) and re-mints the grant's scope through `AuthorizationStore.setAllowlistScope` - the same sealed-ledger path as consent/revoke, so the epoch bump, anti-rollback, tombstones, and session-only fallback are all preserved. It edits ONLY the scope of an ALREADY-CONSENTED capability: it never adds a capability, never touches the `unattended` flag, and never changes identity (the plugin's files are unchanged, so `verify()` still matches), so adding an agent needs no plugin re-pack/re-sign. The plugin can never reach it (a different principal), and submitted ids are intersected with live sessions and filtered through `isValidAllowlistMember`. Edited from Settings -> Encore -> extension details -> Permissions sub-tab (the `AgentDispatchAllowlist` editor in `Extensions/ExtensionDetails.tsx`). A denied `agents.dispatch` (an out-of-date allow list) also raises a throttled operator toast, so it no longer fails invisibly.
- **Dispatch scope on renewed consent.** When updated code requires renewed consent, `ConsentMinter` shows and re-mints the existing exact-agent selection only while the sealed ledger still holds a Dispatch grant and both identities have the same trusted signer. An empty selection stays deny-all. Dispatch must be approved again in the separate high-risk section, and Unattended must be approved again with its own checkbox. Revocation, uninstall, signer changes, and removed manifest capabilities never inherit old access. If the saved selection changes while the prompt is open, confirmation is rejected so the user can review the new offer.

## Renderer panel render host + consent

`PluginPanelFrame.tsx` is the ONE place a panel renders - an Electron `<webview>` guest, isolated per plugin (FC6 / WS-render-host):

- **Per-plugin session.** Partition `plugin:<pluginId>` (in-memory, never `persist:`), so a panel can never see the app's storage nor another plugin's, and everything dies on relaunch. Document URL `plugin-panel://panel/<encoded panelId>` - served by a per-session protocol handler in `plugin-panel-host.ts` (main), which re-checks the Encore flag + grant-gated contributions (`getPanelHtml`) on EVERY load and serves with a restrictive CSP **header + meta** (`connect-src 'none'`, `child-src/frame-src 'none'`, `form-action 'none'`, `base-uri 'none'`; inline script/style allowed, `img/font` `data:` only). Naming contract: `src/shared/plugins/panel-host.ts`.
- **Main-process enforcement.** `will-attach-webview` (`src/main/app-lifecycle/guest-webview-security.ts`) verifies partition and document name the SAME plugin, then forces web prefs: no Node, `contextIsolation`, OS `sandbox`, and the broker-only preload `plugin-panel-preload.js` (the ONLY preload; anything renderer-supplied is stripped). The session cancels ALL non-panel-document requests at the `webRequest` layer (egress denial beneath CSP) and denies every permission. `did-attach-webview` (same module) branches on `isPluginPanelSession`: panel guests get `window.open` denied and ALL navigations/redirects prevented - and NONE of the browser-tab conveniences (shortcut forwarding, JS injection, privileged paste) ever run inside plugin content. The old self-navigation exfil residual is CLOSED in the main process (the `will-frame-navigate` backstop in `src/main/app-lifecycle/main-window-navigation.ts` stays for the remaining srcdoc subframes, e.g. file preview).
- **Bridge (contract unchanged).** Panel HTML still calls `parent.postMessage({ type: 'maestro:invokeCommand', commandId, args }, '*')`. In a top-level guest `parent === window`; the guest preload (source-gated to the panel's own window) forwards that one shape via `ipcRenderer.sendToHost` -> `ipc-message` on the `<webview>` -> `PluginPanelFrame` namespaces it to `<pluginId>/<commandId>` and forwards over the broker-gated `plugins:invoke-command` RPC. One-way; no reply channel. A non-suppressible "from <plugin>" provenance line sits above every panel.
- **Theme (host API 1.25.0).** `PluginPanelFrame` sends a data-only snapshot of the active palette on guest `dom-ready` and on later theme changes over `maestro:panelTheme`. The isolated preload accepts only the fixed `--maestro-*` color list from `src/shared/plugins/panel-theme.ts`, checks each color, then writes root inline CSS properties, root background, and `color-scheme`. Plugin `:root` stylesheet declarations cannot override those inline values. No theme setting or plugin KV entry crosses the boundary; no new capability is granted. Older panels can use CSS fallbacks and gain these tokens automatically on newer hosts.

## Signing / trust

`signing.ts` + `plugin-signature.ts`. An optional `signature.json` (ed25519) covers a deterministic payload built from the SHA-256 of every other file in the plugin dir, so any tampering invalidates it. Statuses:

- `unsigned` - no signature.
- `invalid` - tampered or malformed signature. NEVER runnable.
- `untrusted` - valid signature, signing key not in the trusted set (integral but unknown publisher).
- `trusted` - valid signature, key in the trusted set.

Integrity ("files match what was signed") and trust ("key is recognized") are layered, but only `trusted` unlocks code execution (`isRunnable`). An integral-but-untrusted plugin can be enabled and consented and still never runs its `entry`; it contributes declarative data only. The trusted set is `MAESTRO_PUBLISHER_KEYS` (`src/shared/plugins/publisher-keys.ts`) plus the user's `pluginTrustedKeys` setting.

### Bundled-plugin signing (release vs. dev)

Bundled plugins ship trusted via a build-time signature, not a committed one. The private key is a CI secret (`MAESTRO_PLUGIN_SIGNING_KEY`); release CI writes it to a temp file, runs `maestro-cli plugin sign` over every dir in `examples/plugins/*/`, and packages the resulting `signature.json` into `<resources>/plugins/` via `extraResources`. The matching base64 SPKI public key is baked into `MAESTRO_PUBLISHER_KEYS` in `src/shared/plugins/publisher-keys.ts`, so those signatures resolve `trusted` and `seedBundledPlugins()` keeps the seeded copy. A drift guard in `.github/workflows/release.yml` re-validates the signed plugin against the baked anchor and fails the release if the CI secret and `publisher-keys.ts` ever diverge. The `signature.json` is a release artifact only - it is gitignored (`examples/plugins/*/signature.json`) and must never be committed.

**Testing a bundled code plugin locally.** Dev builds have no CI secret and fall back to the unsigned repo `examples/plugins`, so `seedBundledPlugins()` finds the plugin `unsigned` and `continue`s before copying it into `pluginsDir()`. The plugin is never installed, so there is no panel and no `main.js` to run. (The distinct "panel renders but `main.js` never runs" symptom belongs to a plugin manually installed unsigned into `pluginsDir()` and then enabled - a different path from bundled seeding.) To exercise the real (signed, trusted) path in a dev build:

1. Put the test plugin under `examples/plugins/my-plugin` with manifest `id: "my-plugin"`: the dev seeder only discovers `examples/plugins`, and the folder name must equal the declared id. Generate a throwaway keypair and sign it: `maestro-cli plugin sign examples/plugins/my-plugin --gen-key --key-out ~/maestro-dev-publisher.pem`. This writes `signature.json` (gitignored) and prints the base64 SPKI public key.
2. Add that public key to `pluginTrustedKeys` in the dev profile's Settings. `resolveTrustedKeys()` merges your key with the baked anchor, so the local signature resolves `trusted`. On the next dev startup, the seeder copies the trusted plugin into that profile's plugins directory.
3. Enable the plugin and grant consent; the plugin can now run and receive its granted events.

**Trust model (v1): single key, no revocation.** `MAESTRO_PUBLISHER_KEYS` is an allow-list of accepted keys with no CRL. Rotation is additive-then-prune: add the new public key alongside the old, resign, ship a release, then drop the old entry in a later release once no shipped build still relies on it. A leaked private key can only be revoked by shipping a new release that rotates the anchor - there is no runtime revocation.

## Host-API semver contract

`HOST_API_VERSION` is a permanent public contract once plugins ship. PATCH = host bug fix; MINOR = additive (new contribution point / manifest field / capability, older plugins keep working); MAJOR = remove or change the meaning of an existing one. A plugin pins `maestro.minHostApi`; the host loads it only when same-major and `host >= min`.

The current host is `1.32.0`; it adds request-bound memory command drafts,
selected-memory consent, cancellation and host previews. Earlier additions remain:
`1.30.0` original-audio staging and `1.29.0` verified invocations, TLS, opaque
secrets, confirmed records and durable Cue events. `1.25.0` added resumable `agents.send`, invocation-scoped
public progress, verified plugin-tool caller context, and isolated `agents.generateTitle`.
All sends and title generation require exact-agent Dispatch, unattended consent,
trusted signatures, risk and action guards. See [the Relay contract](docs/agent-guides/RELAY-HOST-CONTRACT.md).
`1.24.0` added host-mediated plugin services.
`1.23.0` added independent plugin settings cards.
`1.17.0` added `media:tools` with the exact
`discord-voice` scope, opaque media jobs and fixed native profiles. STT remains
in the plugin; tools and models are not bundled. (`1.15.0` is taken by the
Board + Profiles work on this fork, so it is skipped here.)
Earlier: `1.16.0` added the metadata-only `session.activated` event topic, the
`sessions.focus` method plus its narrow `sessions:focus` capability, and the
`ui.openPanel` / `ui.closePanel` / `ui.togglePanel` methods plus the optional
panel manifest field `size?: 'default' | 'full'`. `1.14.0` added the `tool.executed` event topic and the
`ui.panelPost` host-to-panel push method; `1.13.0` added the
host-mediated `PluginUiSurface` registry and trusted-chrome guard; `1.12.0`
added the `net:connect` capability and the `net.connect` / `net.send` /
`net.close` methods; `1.11.0` added `groupings` + `ui:grouping`; `1.10.0` added
`iconPacks`; `1.9.0` added `hostViews`, `ui:hostView`, and the
`ui.hostViewUpdate` / `ui.hostViewRemove` methods; `1.8.0` added
`background.list`; `1.7.0` added the history, session, and tab methods,
`transcripts.append`, and the decision / shell / storage SQL / fs watch /
power / background capabilities. Plugins declare the
`maestro.minHostApi` matching the lowest version whose surface they use.

Memory command drafting applies the unattended prompt classifier to the full
host-composed provider input immediately before the isolated launcher. Drafts
use the explicit, separate OpenAI Responses credential and fixed destination. The
host repeats authorization before the bounded tool-free request. Native Viewer
reads retain their ordinary contract.
The draft-specific read is a separate native IPC and applies stricter source
containment. The plugin's `memory.getSelectedSnapshot(requestId)` call returns
only the authorized generator agent ID. The host keeps the selection text and
source identifiers. See [the memory command example](examples/plugins/memory-command-draft/README.md).

## Key invariants and gotchas (read before editing)

1. **Encore gate everywhere.** Any new `plugins:*` channel must throw `'PluginsDisabled'` outside `withIpcErrorLogging` when the flag is off, and any manager method that exposes plugin data must return empty when disabled. The one deliberate exception is `plugins:first-party-set-enabled` (first-party tiles are independent of the community subsystem); do not add a second.
2. **Reads stay pure.** Never call `refresh()` from a read path - it reconciles sandboxes and loops via `plugins:changed`.
3. **Default deny.** Add a host method only by adding it to the `HOST_API` table with its capability; the broker derives authorization from that table. A method missing from the table is unreachable.
4. **fs is re-authorized after symlink resolution.** Never trust the raw path string; resolve the real path and re-`authorize`. The userData/config tree is excluded even under a broad grant.
5. **Net scope alone is not enough.** Hostname scope plus the egress guard (resolved-IP block list + connection pinning + `redirect: 'error'`) together defend `net:fetch`. Do not loosen any one of them in isolation.
6. **Events and sessions are metadata only.** Payloads NEVER contain transcript/prompt text or file contents. Redaction is not a boundary for free-form text. Content is reachable ONLY through the separate, consented, project-scoped, ActionGuard-bounded, audited `transcripts:read` capability - never the event bus.
7. **Built-in wins.** Plugin agents/contributions can never shadow first-party ids.
8. **Host views remain data-only.** A plugin may contribute or update only BlockView data for its own declared host view; it cannot supply HTML, renderer code, cadenza decision actions, or agent-routing data. Enforce `MAX_HOST_VIEW_BLOCKS_BYTES` in both declaration parsing and runtime updates.
9. **Uninstall purges everything it knows about** (dir, toggle, grants + ledger tombstone, KV, `plugins.<id>.*` settings, event subs, host views, grouping snapshots, background services). Add any new per-plugin state to `purgePluginData` or the `index.ts` wiring around it. Known gap: the `storage:sql` database under `<userData>/plugin-data/sql/<id>/` is not purged.
10. **Live but fully gated.** `agents:dispatch`, `process:spawn`, and `net:connect` are wired and reachable, each behind the full gate stack (allowlist/host-scope grant + trusted signature + Pianola risk ceiling + ActionGuard + closed schema; `net:connect` adds wss-only + egress-pinning + socket/frame caps). The direct `agents.dispatch` handler additionally requires separate unattended consent. These conditions are pinned by the AST wiring guard (`plugin-host-deps-wiring.test.ts`): removing a gate, wiring a partial `net.connect` surface, or dropping `dispatchUnattendedAllowed` fails the build and forces a security review. Do not loosen any of them in isolation.
11. **Trusted chrome is permanent.** `PROTECTED_UI_SURFACES` applies to declarative items and every high-trust render tier in collection, aggregation, and at the render boundary. Never create a mount in plugin management/enable-disable, consent, uninstall/grant-revoke, or SSH/permission-mode/agent-identity chrome.

## Honest tier-1 trust model

The `vm` sandbox is realm-escapable. The intrinsics Maestro injects (the SDK, `console`, `setTimeout`) are host-realm functions, so `someInjected.constructor("return process")()` reaches the real `process`, and `codeGeneration.strings: false` only disables code-gen for the context's own `Function`, not the host's. The `vm` is DEFENSE-IN-DEPTH, never the boundary. The real controls are: the separate `utilityProcess` (process + crash isolation), the default-deny broker (which still gates ambient fs/net/exec authority), and signature/consent gating on which code runs at all. Closing the escape fully (an OS-level sandbox dropping ambient authority) is the documented Phase-3 decision. Until then, **enabling a tier-1 code plugin is a full-trust decision - only install plugins you trust.**

## Authoring surface (SDK + CLI)

External authors do not read this repo; two artifacts hand them the contract:

- **`@maestro/plugin-sdk`** (`packages/plugin-sdk/`) - a standalone, dependency-free package that VENDORS the frozen contracts (types, the small runtime values, and the `MaestroSdk` shape) so a plugin project type-checks against the same surface. A drift-guard test keeps the vendored copies in parity with `src/shared/plugins/`; bump the package version in lockstep with `HOST_API_VERSION`.
- **`maestro plugin` CLI** (`src/cli/commands/plugin.ts`) - `init` (scaffold), `validate` (manifest + signature status), `sign` (ed25519, payload byte-identical to `plugin-signature.ts`), `pack` (distributable tgz). See the authoring guide for the workflow.

## See also

- `src/shared/plugins/` - pure contracts (`plugin-manifest.ts`, `permissions.ts`, `contributions.ts`, `events.ts`, `host-api.ts`, `rpc-protocol.ts`, `signing.ts`).
- `src/main/plugins/` - runtime (`plugin-manager.ts`, `plugin-sandbox-host.ts`, `plugin-sandbox-entry.ts`, `plugin-host-handlers.ts`, `permission-broker.ts`, `net-egress-guard.ts`).
- `src/main/ipc/handlers/plugins.ts` - IPC channels and the pure-reads invariant.
- `src/renderer/components/plugins/PluginPanelFrame.tsx` + `src/main/plugins/plugin-panel-host.ts` - the panel render host (isolated webview) + the postMessage bridge.
- [docs/agent-guides/PLUGIN-DEVELOPMENT.md](docs/agent-guides/PLUGIN-DEVELOPMENT.md) - the practical authoring guide.
- `packages/plugin-sdk/` - the `@maestro/plugin-sdk` typed authoring package (vendored contracts + drift guard).
- `src/cli/commands/plugin.ts` - the `maestro plugin` init/validate/sign/pack CLI.

## Virtual session groupings (HOST_API 1.11.0)

`contributes.groupings` adds a presentation-only sidebar mode. A tier-0 grouping
declares `{ id, label, description?, rules? }`; rules are first-match-wins and
may match `toolType`, `cwdGlob`, and `namePattern`, assigning display `group`
and optional `parentGroup` labels. Unmatched sessions appear in **Other**.
Patterns use only the bounded `*` wildcard grammar (all other characters are
literal); no plugin-supplied regular expression is compiled. Groupings never
write `session.groupId` or create, rename, or delete persisted groups.

Tier-1 code may publish a validated metadata-only snapshot through
`ui:grouping`: `maestro.ui.grouping.publish({ id, groups, assignments })` and
`maestro.ui.grouping.clear(id)`. The id must be this plugin's declared local
grouping id; group ids are local, depth is at most two, unknown session ids are
dropped, and snapshots are process-local and purged when the sandbox stops,
the plugin is disabled/uninstalled, or the feature flag is off. `ui:grouping`
is low-risk and unscoped because its only output is virtual presentation.

## Bounded media tools

Host API 1.17.0 adds `media:tools` (exact `discord-voice` scope), opaque media jobs
and fixed native profiles. STT remains in the plugin; no tools/models are bundled.
See [PLUGIN-MEDIA-TOOLS.md](docs/agent-guides/PLUGIN-MEDIA-TOOLS.md) for the contract and runtime prerequisites.

## Plugin settings cards (1.23.0)

Settings-placement panels are independent searchable Settings destinations, not
Display-tab docks. See [the authoring contract](docs/agent-guides/PLUGIN-SETTINGS-CARDS.md).
The manager admits them only for active trusted records with live `ui:panel`
grants. `hostSettings: ["media"]` draws a host-owned link to Host media tools;
it grants no host setting access. Own `ui.openPanel` can navigate to a settings
card; close/toggle remain modal-only. Identity is the existing namespaced panel ID.

## Host-mediated services (1.24.0)

`provides` / pinned `requires` declarations, exact consent scopes and the closed
transcription contract are documented in [PLUGIN-SERVICES.md](docs/agent-guides/PLUGIN-SERVICES.md).
`PluginServiceHost` routes through the existing sandbox result bridge; only
`PluginMediaTools.delegate` mints call-bound aliases. Owner jobs become exclusive,
keep their original deadline/limits and close before result delivery.
Registration and mandatory consumer startup are reconciled through main; optional
dependencies never gate text plugins. Revocation removes registrations and
in-flight work; cancellation remains usable after revoke. No direct peer IPC.
