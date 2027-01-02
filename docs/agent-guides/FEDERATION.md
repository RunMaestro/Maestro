# Federation: Agent Guide

How Federation is put together, and what every change to an agent, a tab, or a setting must do so hosted agents keep working. Read it before you add or change an agent setting, a tab setting, an Edit Agent field, a composer chip, or any feature that acts on an agent. The user-facing story is [docs/federation.md](../federation.md).

## The pieces

An **SSH remote agent** runs its provider on a remote over SSH, driven turn by turn by this desktop. A **hosted agent** lives on a **host**: a `maestro-cli host` (or a full Maestro desktop) on the remote that owns the agent, its tabs, its queue, and its turns. A **peer** is a remote that runs a host. A **conductor** is any desktop or CLI that drives a hosted agent; several can drive the same one.

| Piece                    | What it does                                                                                                                                                                        | Where                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host                     | Owns hosted agents, serves the client protocol, broadcasts every change                                                                                                             | `src/cli/commands/host.ts`, `src/shared/maestro-lib/runtime/server.ts`                                                                                                         |
| Client                   | The protocol a conductor speaks (`MaestroClient`), over an SSH-forwarded WebSocket                                                                                                  | `src/shared/maestro-lib/client/types.ts`, `src/shared/maestro-lib/client/ws-client.ts`                                                                                         |
| Peer mirror              | The desktop's in-memory copy of every peer's agents, kept live from the host's broadcast                                                                                            | `src/main/federation/peer-mirror-service.ts`, `src/renderer/stores/peerMirrorStore.ts`                                                                                         |
| Peer actions             | Every input a conductor sends a hosted agent (send, Stop, tabs, queue, settings), CLI and desktop                                                                                   | `src/shared/maestro-lib/client/peer-actions.ts`                                                                                                                                |
| Lift (Move to Host)      | Moves an SSH agent onto its host; the local agent becomes a pointer                                                                                                                 | `src/shared/maestro-lib/agents/lift-plan.ts`, `src/shared/maestro-lib/agents/lift-run.ts`                                                                                      |
| Settings sync            | Keeps every conductor's copy of a hosted agent's settings in step with the host                                                                                                     | `src/shared/maestro-lib/agents/lift-settings-sync.ts`, `src/renderer/services/liftedAgentSettingsSync.ts`                                                                      |
| Automatic Federation     | Keeps hosts running, installs them, moves SSH agents                                                                                                                                | `src/main/federation/auto-federation.ts`                                                                                                                                       |
| Hosted agent UI          | A hosted agent's Left Bar row (a local record with `liftedTo`), drawn by the normal Main Window and Right Bar; the host sync and the routes to the host; the Add Hosted Agent modal | `src/renderer/services/hostedAgents.ts`, `src/renderer/services/hostedAgentSync.ts`, `src/renderer/services/hostedTurns.ts`, `src/renderer/components/AddHostedAgentModal.tsx` |
| CLI `peer:agent` targets | Routes a verb to a host instead of a local agent                                                                                                                                    | `src/cli/services/peer-resolver.ts`                                                                                                                                            |

The canonical utilities for each are indexed in CLAUDE.md under "Spawning and stopping agents"; read the full entries in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md) before you extend one.

## Who owns a hosted agent's settings

**The host.** A conductor loads the host's records when it connects, and folds in the host's broadcast (`sessions:lifecycleSync` `added` / `updated`) while it stays connected, so a change one conductor makes reaches every other conductor at once. A conductor keeps two kinds of local copy, and the settings sync reconciles both:

- The **pointer** a lift left behind (a `Session` with `liftedTo`). Edit Agent, the bookmark, and `maestro-cli update-agent <local-id>` still edit it, and the sync sends the change.
- **Pending edits** made in a mirrored agent's Edit Agent (`hostedAgentSettingsStore.pending`), held while the peer is down and sent when it reconnects.

The merge is three-way per field against the last value both sides agreed on: a host change is taken, a local change is sent, and both changed (or a first-sync difference) is a **conflict** the person settles: take host, keep mine, or an approved merge. Conflicts surface in the Federation Settings Conflicts modal and `maestro-cli federation conflicts|resolve`. A conductor never pushes a stale copy on its own.

Every setting has one of three scopes, recorded in code:

| Scope      | Meaning                                                                                                | Examples                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `shared`   | On the host; every conductor sees it; the sync sends and takes it                                      | model, effort, nudge, env, working directory, Additional Directories, the Agent Resilience switches, tab name, tab star, pinned messages |
| `personal` | Each conductor's own; sent with that conductor's messages as `TurnOverrides`, never stored on the host | a tab's model, effort, read-only, save to History; thinking display, Enter to send, snoozes, tab order, unread                           |
| `machine`  | Means something on one machine only; never sent                                                        | Left Bar group, SSH settings, the maestro-p binary path                                                                                  |

The tables are `AGENT_PATCH_FEDERATION`, `TAB_PATCH_FEDERATION`, and `TURN_OVERRIDE_FIELDS` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`. They are `Record`s over `AgentPatchField`, `keyof TabPatch`, and `keyof TurnOverrides`, so a new field does not compile until someone decides its scope, and a test checks that every `shared` agent field is actually synced.

**Pinned messages are shared, like the star** (decided 2026-12-23): a pin is about the conversation, which is the host's. `TabPatch.pinnedMessages` carries the whole list and the last write stands. On a host's record an absent list means "this host never held pins" and the client keeps its own; `[]` means cleared, so an unpin of the last one must store `[]`. A host without the `message-pins` capability gets no pin, the pin stays local, and nothing is said. A pin names a transcript row by id, and a row drawn live has another id than the entry the host saves, so always resolve it with `resolvePinnedRow()`, which falls back to the row's text.

**A snooze is personal** (decided 2026-12-23): `hostedAgentSync.ts` passes the ids of the snoozed AI tabs to the projection as `closing`, so the host keeps the tab and nobody else sees a change. Waking clears `hostSeenAt`, so a tab closed on another computer while it slept comes back as a local conversation that resumes on the host at its next send.

### The run settings (Additional Directories, resilience, Codex auto reset, Cyber Access)

`AGENT_RUN_SETTINGS` (`src/shared/maestro-lib/agents/run-settings.ts`) names five fields the host reads when it launches or retries a turn. All five are `shared`, and each has a limit:

| Field                                                 | On the host                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `additionalDirectories`                               | Paths on the host. The setting keeps every entry; a launch leaves out one that is proven absent there (`presentDirectories()`) |
| `retryOnAvailabilityErrors`, `retryOnTokenExhaustion` | Read off the agent's own record by a desktop host and a headless one. Absent means on                                          |
| `codexAutoResetOnExhaustion`                          | Stored everywhere, acted on by a desktop host only. A move to a headless host names it in the plan                             |
| `cyberAccessProgram`                                  | Codex agents only. A tab's own Daybreak switch still goes with each message                                                    |

**A host that does not know them drops them and answers success.** Read back, that looks like "the host cleared them", and a sync would clear them here too. So they are sent, compared, and taken only when the host reports the `agent-run-settings` capability (`MirroredPeer.takesRunSettings`, asked on every attach). Without it the sync leaves them alone and the move names them as staying. Give a later shared field its own capability for the same reason.

Parked env vars (`customEnvVarsDisabled`) never leave this machine. The plan names them and never prints a value.

### What a conductor can know about a hosted agent's env

An env map is written whole, so a conductor that misreads the host's map wipes it. Three cases:

- **Headless host:** its records come whole. No `customEnvVars` means none is set.
- **Desktop host:** env is stripped from every frame and reply a browser can see. A client that proved the CLI secret or a peer grant gets a report instead (`conductorEnvReport()`): the values of non-secret names in `customEnvVars`, and the names of the secret ones in `customEnvVarsWithheld`. It comes with `sessions:getBootstrap` and, for live changes, in a `sessions:agentEnv` frame of `cli` scope after the `sessions:lifecycleSync` one.
- **Desktop host with no `customEnvVarsWithheld`** (an older version): its env is **unknown** (`hostEnvUnknown()`), never empty. No conflict, push, or pull is decided about env, and the agreed baseline stays.

A push names what its writer could not see (`envKeep`, on the wire `customEnvVarsKeep`), and the host merges it into its own current record (`withKeptEnvVars()`). `update-agent --env` sends no keep list and replaces the map.

### Defaults that depend on where the agent runs

An unset setting can mean one thing over SSH and another on the host. An unset Claude token source is the TUI over SSH and the API locally, so a lift writes the resolved one (`liftedTokenSource()`), records it on the pointer, and a Move Back removes it. A surface that shows such a default asks `turnsRunOverSsh()`, not `sessionSshRemoteConfig.enabled`: a hosted agent keeps its SSH config but its host runs its turns.

## Checklist: adding or changing an agent setting

Do this for every new field on `Session` that a person sets (Edit Agent, a toggle, a composer chip, a CLI flag), including ones that look local today.

1. **Decide its scope** with the questions above. "Who should see this change: everyone driving the agent, only me, or only this machine?" If two conductors could reasonably want different values at once, it is `personal`. If it names a path, an ID, or a resource on one machine, it is `machine`.
2. **`shared`**: the host must store it and accept it.
   - Add it to `AgentPatch` (`src/shared/maestro-lib/client/types.ts`), to `buildAgentConfigPatch()` / `applyAgentConfigPatch()` and `AGENT_EDITABLE_KEYS` (`src/shared/maestro-lib/agents/rules.ts`), and to `agentPatchFromConfig()` (`src/shared/maestro-lib/runtime/server-requests.ts`).
   - Validate it in `parsePeerAgentAction()`'s `AGENT_PATCH_CHECKS` (`src/shared/maestro-lib/client/peer-actions.ts`).
   - Add its row to `AGENT_PATCH_FEDERATION` and its spec to `AGENT_FIELDS` (`lift-settings-sync.ts`): how it reads off a record (normalize "unset" to one spelling, or the sync sees a difference that never settles), how it becomes a patch, and whether it is free text two people may both extend (`mergeable`).
   - If a lift must carry it, add it to `planAgentLift()`'s import, or to `IMPORT_GAP_KEYS` so `liftFollowUpPatch()` sends it right after the import.
   - Map the matching `maestro-cli update-agent` flag for `peer:agent` targets (`src/cli/commands/update-agent.ts`).
3. **`personal`**: it rides on each message.
   - Add it to `TurnOverrides` and `normalizeTurnOverrides()` (`client/types.ts`), `TURN_OVERRIDE_FIELDS` and `TAB_PATCH_FEDERATION`, the `send` action parser, and the host's turn assembly (`turns/assemble.ts`, `turns/record-turn.ts`, the queued turn in `runtime/turns.ts`), and the desktop host's queue path (`withQueuedTurnOverrides()` and `queuedItemRunsReadOnly()` in `src/shared/queuedTurnSettings.ts`, `useRemoteIntegration.ts`, and the user entry `markTabRunningQueuedItem()` writes, which the exit synopsis reads).
   - Read it off the tab in `hostedTurnOverrides()` (`src/renderer/services/hostedTurns.ts`), so the normal composer's control sends it, and add the flag to `maestro-cli send <peer:agent>` (`peerTurnOverrides()` in `src/cli/commands/send.ts`).
4. **`machine`**: record the row with its reason, and keep the field out of `AGENT_FIELDS`. Nothing else.
5. **Cannot reach the host yet** (no `AgentPatch` field): list it in `HOSTED_SETTINGS_NOT_YET_SYNCED` with the reason, and in the "Known limits" of [docs/federation.md](../federation.md). A silent gap is a bug.
6. **Document it**: the "Settings live on the host" list in [docs/federation.md](../federation.md), the parity rows in [CLI-UI-PARITY.md](CLI-UI-PARITY.md), and tests in `src/shared/maestro-lib/agents/__tests__/lift-settings-sync.test.ts`.

## Checklist: a feature that acts on an agent

A hosted agent's state is not in `sessionStore`; it is in the peer mirror, and its turns run on the host. What `sessionStore` holds is its Left Bar row: a local record with a `liftedTo` pointer (a lift leaves one; Add Hosted Agent makes one, `addHostedAgent()`). Only agents with a row show in the Left Bar. The row draws through the normal Main Window and Right Bar like any agent (`startHostedAgentSync()` folds the host's tabs, transcripts, and queue into it). There is no hosted view of its own, and there must never be one. For any new action on an agent (a button, a palette command, a verb):

- **Does it make sense on a hosted agent?** If yes, it needs a peer action (`PeerAgentAction` and `runPeerAgentAction()`), a host-side handler, a route at the existing control's choke point (`src/renderer/services/hostedTurns.ts`), and the CLI's `peer:agent` routing (`routeAgentTarget()`), all the same change. Never a second, hosted-only control.
- **Does it read the agent's settings?** Read the host record for a hosted agent, never the pointer's copy.
- **Does it start a turn?** The renderer routes hosted turns through `sendHostedTurn()`. The CLI routes a local hosted-agent ID through `liftedPeerTarget()`, and direct provider launch paths use the hosted launch guards. An unattended turn started in the main process (a Cue prompt, a group chat participant, a plugin turn, a `groomContext()` call with an `ownerAgentId`) asks `hostedTurnRunner(agentId)` before it builds a launch, and runs on the host through it. A window that keeps the record of a turn itself (the inline wizard) runs it with `runHostedUnattendedTurn()`. A shell command is no turn, and runs on the host too: a chat `!command` through `runHostedShellCommand()`, a Cue one through `hostedTurnRunner(agentId)` with `shell`. A turn that reaches a local launch anyway is refused (`checkHostedAgentLaunch()` throws). A headless CLI run (`playbook`, `run-doc`, `goal-run`) refuses a hosted agent and names the command that runs on the host. Station rows stay remote-only when `federationHostedAgents` is off or the host is unavailable. Existing unmarked rows keep their prior behavior when hosting is off.
- **Does it name another agent by id?** Ids differ across machines: a lifted agent's id on the host is not its local id (`liftedTo.agentId`). See the peers section below.
- **Does it remove transcript entries?** The host deletes them and writes their ids on the tab record (`deletedEntryIds`, see `withDeletedEntryIds()`). Every client filters them in `projectHostedSession()`. Never infer a delete from an entry missing from a host read: the read is a tail, and a desktop host persists only part of a tab. Message delete (`deleteTabMessage()`, the `delete-message` peer action) is the reference.

A station-created row stores its origin on the local pointer as `liftedTo.stationRemoteId`. This machine-only value binds the row to the SSH configuration ID. Use it with the exact `liftedTo.agentId` for station actions. Peer labels can change. Station rows use the normal hosted settings and turn overrides, and their host owns move and export operations.

## Linked stations

Station links live in the desktop profile, keyed by SSH configuration ID. The lifecycle owner reconciles membership only after local sessions have loaded successfully and `hostReportIsCurrent()` accepts the peer's full report. The shared hosted row builder creates missing pointers. Existing hosted rows retain their IDs and group assignments.

`projectStationSidebar()` reads group membership and worktree ancestry from the peer's roster. Displayed groups use IDs scoped to the station's remote ID, and a worktree's host parent ID is mapped to the corresponding local pointer in the same station. These display relationships stay in the sidebar projection. Group collapse preferences belong to the conductor and are shared by the Left Bar and `federation station collapse|expand --group` via `setStationGroupCollapsed()`. During a disconnect, the projection uses the last mirrored roster for as long as that roster is available.

A hosted row uses its explicit station binding or previously confirmed host ID. An unbound legacy row resolves its saved Federation peer label. A current linked roster that lists the agent confirms that association, and the row saves the SSH ID for future renames. Competing label claims leave an unbound row outside the station group and suspend its hosted actions. When hosting is off, a lifted agent's sends wait for the return to complete. The return contacts the Federation owner, and subsequent SSH execution uses the agent's editable SSH configuration.

The renderer tracks pending creation, opening, close, and tab edits by SSH remote, host agent, and tab ID. Linking or unlinking a station keeps those operations on the same host. Closing a tab during creation can leave a close owed to the original host. Sync retries an uncertain owed close at most once per 30 seconds while a current roster still lists the tab. A current roster settles the retry when the tab had already been listed and is now absent, or when the host confirms the agent's removal.

Settings sync waits for a current report before applying changes in either direction. For a linked station, pending settings work and conflict decisions follow the SSH ID and host agent ID through label changes. Use the target printed by `maestro-cli federation conflicts` when resolving a conflict from the CLI.

Opening a host-owned History entry requires a current roster from its owning host. The History panel focuses the host's open tab or reopens a tab from the host's retained stack. For scoped requests the client requires the `scoped-tab-reopen` host capability before dispatch, and the host checks the native-session binding again. Unscoped tab reopen remains available on older hosts.

When a conversation has no matching open or retained tab, its entry stays in History and the panel shows a refusal.

A disconnect or removal of the SSH configuration leaves the last known rows in place. Unlink persists the local decision first so the next startup can finish cleanup if the session write was interrupted. Only station-created rows are removed. A desktop host excludes those rows from its CLI roster and lifecycle reports so reciprocal links cannot forward pointers as new agents.

Station-created rows show read-only SSH ownership in Edit Agent. Change their working directory on the owning station. Use **Unlink Station** to remove those rows from this desktop. Independently added or lifted rows keep their individual controls, including when a linked station displays them.

## The host on this computer

A desktop opened beside a headless host (**Open alongside** in the hand-over window, or `--attach-host`) shows that host as a linked station with the ID `local:host`. `claimStartupDataDir()` moves the app to its own profile, so the host stays the only writer of its data directory. `localHostStation()` is synthesized at start and never stored with the paired stations, and `acquireLocalHostLease()` reads the host's port from its discovery file.

Its rows carry no station SSH configuration: the files, git, and terminals are on this computer. A row keeps the SSH configuration that the host itself uses. The ID does not start with `paired:`, so the refusals for paired stations do not apply.

An agent record made in the attached profile would disappear when the window takes the host over. Every path that creates an agent asks `isAttachedToHost()` or `refuseAgentOutsideHost()` first (`src/renderer/services/attachedHost.ts`). A new path must do the same.

## Terminals on a paired station

A station paired without SSH has no terminal tab. `stationTerminalRefusal()` names the host, and every path that would create a tab asks it first: Cmd+J and the tab menu (`tabStore.createTerminalTab`), the mode toggle, tiling, a code block's Run button, and `maestro-cli open-terminal`. Main refuses `process:spawnTerminalTab` for such an agent as well, because a local shell would be on the wrong computer.

A real terminal there is **not built, and waits for the maintainer's decision**. What exists already: the host's approval screen says the paired computer can "run your agents and terminals", and the host's bridge accepts `process:spawnTerminalTab`, `write`, `resize` and `kill` from an admitted peer (`bridgeDenyList.ts`). What is missing is the conductor's side, plus controls that a remote shell should have:

1. **Conductor:** route the four terminal calls of a paired agent over its existing peer connection, and feed the host's `process:data` and `process:exit` for that terminal into the tab. Reconnecting attaches to the live shell. It never starts a second one.
2. **Host switch:** "Allow terminals from this device", per paired device, off by default, checked on the host for every call. A switch that the conductor checks protects nothing. It limits the terminal surface only: a peer that may run agents and change files can still run commands through an agent.
3. **Scope:** a peer may write to, resize, or kill only a terminal that it opened, and it starts in the agent's folder.
4. **Visible on the host:** the host lists the open remote terminals by device, logs each open and close (never the content), and can end one. Removing the device ends its shells at once.

The open question is item 2: use the approval that pairing already gives, or ask for terminals separately. Asking separately is the safer choice, and stations that are paired today would have to turn it on.

## Browser tabs through a paired station

`/tcp` on the paired connection (`src/main/web-server/routes/pairedTcpRoute.ts`) opens TCP connections from the host for the conductor's browser tabs. The **host** decides, in its main process:

1. **Host switch, per paired device:** `networkAccess` on the record in `PairedDevices` (`lite-paired-devices.json`). Federation decision: **machine**, and it belongs to the host. It is no agent or tab setting, it never crosses the wire, and a conductor only learns it from a refusal (`TCP_NETWORK_OFF_CLOSE_CODE`). Absent means off, so a pairing made before the switch gains nothing by an update. A new Federation pairing starts with it on, because the approval text names it.
2. **Who may change it:** the desktop window (`remoteAccess:*` is desktop-only IPC) and the local CLI. The CLI's `on` asks the person at the host in a native dialog, because a paired conductor can make an agent on the host run that command. Do not add a path that skips the question.
3. **Off cuts open tunnels:** `PairedDevices.onReduced()` makes each open socket check again at once. A poll every 2 seconds catches the rest.
4. **Link-local and metadata addresses** are refused after the host resolved the name, and the connection goes to the address that was checked (`checkedLookup()` in `src/main/browser-tunnel/address-filter.ts`), so DNS rebinding does not get through. Over SSH, `sshd` resolves names, so only a literal address can be refused there.
5. **The log** has one line for each open and each refusal: device, target, result. Never a URL, a path, or content.

The switch limits browser tabs only. A peer that may run agents can still reach the network through one.

## For acappella: consult, delegation, peers, and the other branch-only settings

acappella carries settings rc does not have yet: agent peers and their grants (`peerAgents`, `groupPeerAccess`, `worktreePeerAccess`), Agent Delegation, consults beyond `ask`, Local Models, Models, System One, and Ensemble. When acappella merges this Federation work, **every one of its agent and tab settings goes through the checklist above**, and these need more than a row:

- **Peer grants name agent ids.** A grant on a lifted agent names local agent ids the host does not know. Decide per grant: a grant between two agents on the same host is `shared` but must be rewritten to host ids at lift time (both ends lifted) and kept in host ids after; a grant that names an agent on another machine cannot be honored by the host's turns and must be shown as such, not dropped silently. The host evaluates grants (its turns call `maestro-cli` there), so the host needs the grant fields in `AgentPatch` and `applyAgentConfigPatch()`.
- **Delegation and consults from a hosted agent's turn** run on the host, with the host's `maestro-cli`, so their targets are the host's agents. A target on the laptop is a `peer:agent` route the host does not have; refuse it with a clear message until hosts can reach back.
- **Model and provider pickers** list what this machine finds. For a hosted agent, prefer the host's list (`providers.models` on the client) wherever the pick is `shared`.
- **System One, Local Models, Ensemble**: decide per setting whether it configures the agent (`shared`, the host needs it) or this conductor's tools (`personal` or `machine`). A local model path is `machine`.
- **Edit Agent tabs and panels acappella adds**: each field in them is a row in `AGENT_PATCH_FEDERATION` (or `HOSTED_SETTINGS_NOT_YET_SYNCED`), and the hosted agent's normal Edit Agent saves them onto its record for the settings sync to send.

## Maestro Crew settings & hosted mirror

Maestro Crew (`encoreFeatures.crew`, documented in [docs/crew.md](../crew.md)) keeps its configuration out of `Session` patches and classifies settings across the same three Federation scopes:

| Scope      | Crew Settings & State                                                                                                                                                                                                                                                                                    | Why                                                                                                                                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine`  | `configDirOverride`, `reposDirOverride`, `localInference` (loopback endpoint/model), local setup/install paths, `crew-cache.sqlite` / optional `ledger.db` / `crew-hq.sqlite` read handles, and desktop-only `model-profiles.json` harness overrides                                                     | Machine-local paths, loopback runtimes, and desktop-only harness profile overrides; never synced across hosts                                                                                                                                             |
| `personal` | `workspaceScope`, `defaultWindowMode`, `defaultBanterLevel`, `banterMode`, `spotlightAiPolishEnabled`, `spotlightProvider`, `powerUserMode`, `customDraftDirectiveTemplate`, `showLiveStatusBarChip`, `notifyOnGateRejection`, `sanitizedShareMode`, visual stage layout (`maestro.crew.txVisualLayout`) | Conductor-specific presentation, privacy, and workflow defaults; each conductor can choose independently without conflict                                                                                                                                 |
| `shared`   | Remote workspace Crew tasks, `[CREW-PUSHBACK]` cards, rigor/autonomy posture badges, and audited telemetry living on a peer host                                                                                                                                                                         | Owned by the peer host and surfaced to conductors strictly via the read-only, memory-only **Hosted Remote Peer Crew Mirror** (`HOSTED` pill / `maestro-cli crew federation peers`), with regulated enclaves quarantined and all remote mutations disabled |

## Known gaps on rc

- A snooze made on a desktop HOST closes the tab on its clients: `tabs_changed` and the `get_sessions` projection list only the open tabs, so a parked one reads as closed. Fixing it needs the parked ids in both.
- Tab order is each computer's own. There is no reorder action for a host tab, and a tab opened elsewhere is added at the end.
- A conversation resumed into a host tab brings its provider session, not its earlier transcript: the other computers draw only what follows.
- Parked env vars (`HOSTED_SETTINGS_NOT_YET_SYNCED`) have no host field. Codex auto reset has one, and a headless host does not act on it.
- The entries a hosted agent recorded before its move are shown only on the computer it moved from. A synopsis its host is still writing when a Move Back reads the History does not come home.
- A hosted chat turn's `agent.completed` and its Usage Dashboard query belong to the computer that sent the message (`createHostedTurnEndFeed()`). A turn whose events were lost (`gap`) produces neither. A host too old to name the sender makes Cue fire on every connected computer and records no query.
- The mirror composer's model picker lists this machine's models; the mirror's Edit Agent uses the host's (it presents the agent as running over SSH on its remote).
- The Federation Settings Conflicts modal has no hotkey on purpose: it is reached from the conflicts toast, the command palette, and the menu, and only while conflicts exist.
- Agent modals (`maestro-cli modal`) are machine-local: a modal shows on the desktop the agent's CLI is connected to. An agent on a headless host cannot open one on a client.
- A secret env var on a desktop host cannot be compared or sent by the settings sync, because the host gives only its name. `maestro-cli update-agent <peer:agent> --env` still sets it.

## Verifying a change

Unit tests cover the pure pieces (`lift-settings-sync.test.ts`, `peer-actions.test.ts`, `liftedAgentSettingsSync.test.ts`). A change to what crosses the wire also needs one live run: a remote reachable over SSH running `maestro-cli host`, two conductors (two desktops, or a desktop and the CLI), a change on each, and a check that both see it and that the host's record (`maestro-cli show agent <peer:agent> --json`) holds it.

## Commonly-reimplemented functions: Federation and hosted agents

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Spawning and stopping agents (process, SSH, env, prompts)

- **Which machine an agent's browser tabs load through (the SSH / paired-host tunnel):** `browserRouteOf()`, `runsOnAnotherMachine()` in `src/shared/browserTunnel.ts`; `prepareBrowserPartition()` in `src/main/browser-tunnel/index.ts`; `useBrowserTunnel()` in `src/renderer/hooks/browser/useBrowserTunnel.ts`
- **Whether a browser tunnel may open an address, and connecting to what was checked:** `checkedLookup()`, `isBlockedTunnelAddress()`, `isBlockedTunnelHost()` in `src/main/browser-tunnel/address-filter.ts`; the host's per-device switch is `PairedDevices.setNetworkAccess()` in `src/main/lite/pairing/paired-devices.ts`
- **Whether a tab's failed message goes again by itself (here or on its host):** `useTabRetrying()`, `useHostRetriesTab()` in `src/renderer/hooks/agent/useTabRetrying.ts`
- **Finding the `maestro-cli host` on an SSH remote (Federation):** `discoverRemoteHost()`, `startRemoteHost()`, `buildRemoteMaestroCliScript()`, `buildRemoteScriptArgs()` in `src/shared/maestro-lib/client/remote-discovery.ts`
- **Forwarding a Federation remote's host to the laptop:** `getSshForwardManager().acquire(remote)`, `SshForwardLease.setBackoffCeiling()`, `buildSshForwardMasterArgs()`, `buildSshMuxArgs()`, `buildSshForwardArgs()` in `src/shared/maestro-lib/client/ssh-forward.ts`
- **A login or install for an agent on a paired station:** `usePairedStation()` in `src/renderer/hooks/federation/usePairedStation.ts`, `<HostCommand>` in `src/renderer/components/ui/HostCommand.tsx`, `pairedStationRemoteIdOf()`, `agentShellPrefix()`, `isProcessOfAgent()` in `src/shared/executionTarget.ts`
- **Refusing a terminal tab for an agent on a paired station:** `refuseStationTerminal()`, `stationTerminalRefusal()` in `src/renderer/services/stationTerminal.ts`, over `pairedStationOf()` in `src/renderer/hooks/federation/usePairedStation.ts`
- **A sign-in failure of an agent only its host knows:** `noteHostSignInFailure()` in `src/renderer/services/hostSignInFailure.ts`, `BlockedAgent.hostAgent` in `src/renderer/stores/authOutageStore.ts`
- **Resending a hosted agent's failed turn on its host:** `failedHostedTurnItem()` in `src/renderer/services/hostedLinkLoss.ts`, reached through `replayAfterAuth()` in `src/renderer/stores/retryStore.ts`
- **Closing the tool rows a turn left open:** `settleOpenToolCalls()` in `src/shared/types.ts`
- **Which env vars a Federation lift sends:** `planLiftEnv()`, `providerSessionDirSelector()`, `liftSessionDirProblem()` in `src/shared/maestro-lib/agents/lift-env.ts`
- **A lifted agent's pointer and send refusal (Federation):** `readLiftedTo()`, `hostedPointer()`, `liftedSendRefusal()`, `liftedAgentRef()`, `liftedOwnerOfProcess()`, `peerAgentRef()` in `src/shared/maestro-lib/agents/lift-pointer.ts`
- **Planning a Federation lift (refusals, payload, plan):** `liftRefusal()`, `planAgentLift()`, `liftRemoteCwd()`, `liftedAutoRunFolder()`, `liftSshRemoteId()`, `LiftPlanStay` in `src/shared/maestro-lib/agents/lift-plan.ts`; `liftBusyReason()` in `src/shared/maestro-lib/agents/lift-pointer.ts`
- **Importing a lifted agent on a host (headless or desktop, `import_agent`):** `planAgentImport()` in `src/shared/maestro-lib/agents/import-plan.ts`; `importAgentIntoDesktop()` in `src/main/federation/import-agent.ts`; `importInputFromMessage()` in `src/shared/maestro-lib/runtime/server-requests.ts`
- **Running a Federation lift (CLI and desktop Move to Host):** `runLift()`, `formatLiftPlan()`, `LiftRunError`, `providerEnvVarsOf()` in `src/shared/maestro-lib/agents/lift-run.ts`; `liftAgentFromDesktop()` in `src/main/federation/lift.ts`
- **Moving a hosted agent back from its host (CLI and desktop Move Back from Host):** `runReturnFromHost()`, `withReturnedFromHost()`, `readReturnedFromHost()` in `src/shared/maestro-lib/agents/lift-return.ts`; `returnAgentFromDesktop()` in `src/main/federation/lift.ts`
- **A held queued message across Move to Host and Move Back (`import-held`):** `HOST_CAPABILITIES`, `HostCapability` in `src/shared/maestro-lib/client/types.ts`; `ReturnedHeldItem`, `ReturnedFromHost.heldQueue` in `src/shared/maestro-lib/agents/lift-return-record.ts`
- **Replacing the copy an earlier Move Back left on a host (Federation):** `staleCopyMismatch()` in `src/shared/maestro-lib/agents/import-plan.ts`; `keepDivergentHostTabs()`, `HostTabMerge` in `src/shared/maestro-lib/agents/lift-run.ts`; `formatHostTabMerge()` in `src/shared/maestro-lib/agents/lift-plan.ts`
- **Whether one transcript holds another (two copies of one tab):** `transcriptContains()`, `containingTranscript()`, `furtherTranscript()`, `conversationTurns()`, `TranscriptMatchOptions` in `src/shared/maestro-lib/agents/lift-return-record.ts`
- **A hosted agent's env as its host reports it (withheld names, keep list, unknown):** `conductorEnvReport()`, `withKeptEnvVars()` in `src/shared/agentEnvironment.ts`; `hostEnvUnknown()` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`
- **Where a hosted agent's turns run, and the token source a lift writes:** `turnsRunOverSsh()`, `liftedTokenSource()`, `withoutLiftedTokenSource()` in `src/shared/maestro-lib/agents/lift-pointer.ts`
- **Keeping a hosted agent's settings on its host (Federation):** `planLiftedSettingsSync()`, `liftFollowUpPatch()` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`; `startLiftedAgentSettingsSync()` in `src/renderer/services/liftedAgentSettingsSync.ts`
- **Naming the computer a message was sent from:** `sentFromFields()`, `originHostFields()` in `src/renderer/services/thisComputer.ts`; `isSharedConversation()` in `src/renderer/utils/logEntries.ts`; `<OriginHostPill>` in `src/renderer/components/ui/OriginHostPill.tsx`
- **A `peer:agent` target on the CLI (Federation):** `routeAgentTarget()`, `resolvePeerAgent()`, `withPeerAgent()`, `connectPeer()`, `listHostAgents()`, `listFederationPeers()`, `findPeerRemote()`, `peerIdFor()`, `watchPeerConnection()`, `liftedPeerTarget()`, `hostCallError()` in `src/cli/services/peer-resolver.ts`
- **Connecting to a Federation peer's host (CLI and desktop):** `connectPeerClient()`, `federationPeersOf()`, `peerIdFor()`, `peerForwardError()`, `watchPeerConnection()`, `PeerConnectError` in `src/shared/maestro-lib/client/peer-connection.ts`
- **Driving a Federation peer's agent (CLI and desktop):** `runPeerAgentAction()`, `parsePeerAgentAction()` in `src/shared/maestro-lib/client/peer-actions.ts`; `PeerMirrorService.act()` in `src/main/federation/`
- **An agent's run settings on its host (Additional Directories, resilience, Codex auto reset, Cyber Access):** `AGENT_RUN_SETTINGS`, `runSettingsProblem()` in `src/shared/maestro-lib/agents/run-settings.ts`; `liftSyncValueText()` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`
- **Additional Directories from an unchecked value, and the ones that exist here:** `readAdditionalDirectories()` in `src/shared/additionalDirectories.ts`; `presentDirectories()` in `src/shared/maestro-lib/launch/cwd.ts`
- **Reading a hosted agent's data from its host by local id (CLI, falls back to local):** `readFromHost()`, `HostedRead` in `src/cli/services/peer-resolver.ts`
- **Mirroring a Federation peer in memory (desktop):** `applyPeerEvent()`, `mirrorKey()`, `replacePeerAgents()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `foldLiveTurn()`, `coalesceTurnEvents()` in `src/shared/maestro-lib/client/live-turn.ts`; `getPeerMirrorService()` in `src/main/federation/index.ts`
- **How often the peer mirror redials a host that is down:** `MIRROR_IDLE_REDIAL_MAX_MS`, `MIRROR_ACT_PROBE_COOLDOWN_MS` in `src/main/federation/peer-mirror-service.ts`; `noteHostedAgentsChanged()` in `src/main/federation/index.ts`; `withHostedAgentsNote()` in `src/main/ipc/bootstrap/sessions-persisted.ts`
- **The peer mirror's History cache (a host announcing a History write, merged pushes):** `MIRROR_UNANNOUNCED_HISTORY_TTL_MS` in `src/main/federation/peer-mirror-service.ts`; `MIRROR_HISTORY_PUSH_MERGE_MS` in `src/shared/maestro-lib/client/peer-mirror.ts`
- **How an item left a host's queue (started or removed):** `queueExitOf()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `desktopQueueChanges()`, `toQueuedItemSnapshot()` in `src/shared/queueSnapshot.ts`; `broadcastDesktopQueueChanges()` in `src/main/web-server/queue-change-broadcast.ts`
- **A desktop host's queue frames as changes (a sequence, a client capability):** `QUEUE_CHANGES_QUERY_PARAM`, `QueueChangesFrame` in `src/shared/queueSnapshot.ts`; `queueChangesSeq()`, `queueChangesSeqs()`, `recordFramedQueue()`, `forgetFramedQueue()` in `src/main/web-server/queue-change-frames.ts`
- **Pushing the tab list to typed sockets while Live Mode is off:** `broadcastStoredTabChanges()` in `src/main/web-server/stored-tab-broadcast.ts`
- **Installing maestro-cli on an SSH remote (Federation):** `setupRemoteHost()`, `installRemoteCli()`, `resolveLocalCliBundle()` in `src/shared/maestro-lib/client/remote-install.ts`; `setupHostFromDesktop()` in `src/main/federation/setup-host.ts`
- **Whether a remote's Maestro can run hosted agents (version skew, minimum):** `buildRemoteHostStatusReport()`, `hostedAgentSupportFor()`, `remoteVersionSkew()`, `MIN_HOSTED_AGENT_HOST_VERSION` in `src/shared/maestro-lib/client/remote-host-status.ts`; `hostStatusFromDesktop()` in `src/main/federation/host-status.ts`
- **Keeping a Federation host running across reboots (service):** `installRemoteService()`, `buildRemoteServiceScript()`, `describeRemoteService()` in `src/shared/maestro-lib/client/remote-service.ts`
- **Stopping or removing a Federation host on an SSH remote:** `stopRemoteHost()`, `surveyRemoteHost()` in `src/shared/maestro-lib/client/remote-uninstall.ts`
- **Automatic Federation (keep hosts, install, move SSH agents):** `AutoFederationCoordinator` in `src/main/federation/auto-federation.ts`; `useFederationAutoStore` in `src/renderer/stores/federationAutoStore.ts`; types in `src/shared/federationAuto.ts`
- **Whether an SSH remote takes part in Federation:** `isFederationRemote()`, `federationFieldFor()` in `src/shared/federationRemote.ts`
- **How a local agent stands with Federation (badge, Move to Host):** `agentFederationStatus()`, `canMoveToHost()`, `isPeerFederated()` in `src/renderer/utils/peerMirrorView.ts`; `<AgentModePill>` in `src/renderer/components/SessionList/AgentModePill.tsx`
- **Which hosted agents the Left Bar shows, and adding one:** `liftedAgentKeys()`, `findLiftedAgent()` in `src/shared/maestro-lib/agents/lift-pointer.ts`; `listHostedAgents()`, `addHostedAgent()`, `resolveHostAgentRef()` in `src/renderer/services/hostedAgents.ts`
- **A hosted agent drawn as its own Left Bar record (renderer):** `projectHostedSession()` in `src/renderer/utils/hostedSession.ts`; `startHostedAgentSync()` in `src/renderer/services/hostedAgentSync.ts`; `sendHostedTurn()`, `interruptHostedTurn()`, `openHostedTab()` in `src/renderer/services/hostedTurns.ts`
- **Merging a host's transcript into a hosted tab (rows keep their objects):** `mergeHostedLogs()` in `src/renderer/utils/hostedSession.ts`; `MirrorTranscriptSlot.carryoverVersion` in `src/renderer/stores/peerMirrorStore.ts`; `LogEntry.rowKey` in `src/renderer/types/index.ts`
- **Keeping a closed hosted tab closed while its host catches up:** `closingHostTabIds()`, `closeHostedTab()` in `src/renderer/services/hostedTurns.ts`, fed to `projectHostedSession()` as `closing`
- **A tab opened while its host is down, made on the host later:** `openHostedTabOrHere()`, `createPendingHostTabs()`, `pruneHostedTabBooks()` in `src/renderer/services/hostedTurns.ts`; `readRequestedTabId()` in `src/shared/maestro-lib/client/types.ts`; `retargetLeafTab()` in `src/renderer/utils/panelLayout.ts`
- **A past conversation reopened on a hosted agent (its tab, then its provider session):** `resumesOnHost()`, `hostTabForInput()` in `src/renderer/services/hostedTurns.ts`
- **Sharing a tab's pinned messages with its host:** `setTabPins()` in `src/renderer/services/messagePins.ts`; `pinHostedTab()`, `offerLocalPins()` in `src/renderer/services/hostedTurns.ts`; `sameMessagePins()`, `resolvePinnedRow()` in `src/shared/messagePins.ts`
- **A turn queued on this machine for a hosted agent:** `handQueuedItemToHost()`, `sendTakenItemToHost()`, `isQueuedItemForHost()`, `queuedItemHostSend()`, `queuedItemHostOverrides()` in `src/renderer/services/hostedQueuedTurn.ts`; `ExecuteCommandQueued` in `src/main/web-server/types.ts`
- **A hosted tab's line (later messages wait while a turn or a consult is on its way to the host):** `holdHostedTabLine()`, `releaseHostedTabLine()`, `hostedTabHoldsLine()`, `onHostedTabLineChanged()` in `src/renderer/utils/hostedTabLine.ts`; `hostedTabHasLocalLine()` in `src/renderer/services/hostedQueuedTurn.ts`
- **Drawing a hosted tab busy through a hand-over:** `hostQueueHandOver()`, `UNNAMED_HAND_OVER_MS` in `src/renderer/utils/hostedSession.ts`; `hostedTabsHandingOver()`, `hostHandOverClock()`, `nextHostHandOverDeadline()`, `pruneHostHandOvers()` in `src/renderer/utils/hostedTabLine.ts`
- **A new message for a hosted agent, sent or kept while the host is away:** `sendHostedTurnOrKeep()` in `src/renderer/services/hostedSend.ts`
- **A message kept for a host that could not take it (auto-retry):** `keepTurnForHost()` in `src/renderer/services/hostedQueuedTurn.ts`; `outageCauseOf()`, `wouldAutoRetry()`, `settleRetryOnHost()`, `settleAnsweredRetryOnHost()`, `notOnHostText()`, `retryConnectionOutagesNow()` in `src/renderer/stores/retryStore.ts`
- **The bubble of a message kept for a host (drawn once):** `keptForHostText()` in `src/renderer/services/hostedQueuedTurn.ts`; `HOST_COPY_CLOCK_SKEW_MS` in `src/renderer/utils/hostedSession.ts`; `LogEntry.keptForHost`, `QueuedItem.keptEntryId` in `src/renderer/types/index.ts`
- **A hosted turn cut by a lost link to its host:** `hostLinkLostError()`, `noteHostedTurnsCut()`, `settleCutHostedTurns()`, `endHostedTurnsHere()`, `cutTurnUndecided()`, `pruneHostedLinkLoss()` in `src/renderer/services/hostedLinkLoss.ts`; `hostLinkNoteId()` in `src/renderer/utils/hostedSession.ts`
- **Whether a kept message already ran on its host:** `cutTurnFate()` in `src/renderer/services/hostedLinkLoss.ts`; `userEntryAnswered()`, `turnEndedAfter()`, `isSameUserEntry()`, `turnEntryIdFor()` in `src/shared/maestro-lib/agents/rules.ts`; `invokeAsBridge()` in `src/main/web-server/handlers/bridgeHandlers.ts`
- **An errored hosted turn, and who owns its retry:** `hostRetriesTurn()`, `hostRetryCardStands()` in `src/shared/maestro-lib/agents/rules.ts`; `HOST_RETRIES_TEXT`, `HOST_TURN_ERRORED_TEXT`, `hostSettledText()`, `heldOnHostOf()` in `src/renderer/stores/retryStore.ts`
- **A failed turn a headless host retries (shared schedule):** `createTurnRetries()` in `src/shared/maestro-lib/runtime/turn-retries.ts`; `retryStrategyFor()`, `nextRetryAt()`, `retryHoldScopeFor()` in `src/shared/retryClassification.ts`; `ExecutionQueueOptions.retryScope` in `src/shared/maestro-lib/turns/queue.ts`
- **The messages waiting on a headless host, on disk:** `createWaitingTurnsStore()` in `src/shared/maestro-lib/runtime/waiting-turns-store.ts`, restored by `RuntimeTurns.restore()`
- **Proving an agent main adds is on disk (the sessions save queue):** `runInSessionsSaveQueue()` in `src/main/ipc/handlers/persistence.ts`, `readSavedSessions()` in `src/main/stores/saved-sessions.ts`
- **A host tab's pending-retry report (a desktop host's own Agent Resilience):** `noteAiTabRetryPending()`, `isAiTabRetryPending()`, `forgetAiTabRetryState()` in `src/main/utils/ai-tab-retry-state.ts`; `AITabRecord.retryPending` in `src/shared/maestro-lib/store/records.ts`
- **Whether a host's report is current after a reconnect:** `hostReportIsCurrent()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `requestPeerReport()` in `src/renderer/services/peerMirror.ts`; `HOST_REPORT_REQUEST_MS` in `src/renderer/services/hostedLinkLoss.ts`
- **Whether a provider launch for a hosted agent may start on this machine:** `checkHostedAgentLaunch()` in `src/main/utils/hosted-launch-guard.ts`; `HOSTED_STATELESS_HELPERS`, `statelessHelperOfProcess()`, `hostedLaunchVerdict()` in `src/shared/maestro-lib/agents/hosted-launch.ts`
- **Running an unattended turn of a hosted agent on its host (`agent-run`):** `hostedTurnRunner()` in `src/main/utils/hosted-launch-guard.ts`; `runHostedAgentTurn()` in `src/main/utils/hosted-agent-turn.ts`; wire shape in `src/shared/maestro-lib/client/agent-run.ts`
- **Running a shell command for another machine on this host (Cue, `agent-run` with `shell`):** `runShellAsk()`, `startShellProcess()`, `shellRunRefusal()` in `src/shared/maestro-lib/runtime/shell-process.ts`; `AgentRunShell`, `parseWireShellEnv()` in `src/shared/maestro-lib/client/agent-run.ts`
- **Running a hosted agent's turn on its host from a window (the inline wizard):** `runHostedUnattendedTurn()`, `stopHostedUnattendedTurn()`, `runsOnFederationHost()` in `src/renderer/services/hostedUnattendedTurn.ts`
- **Consulting a hosted agent on its host:** `askMirrorConsult()` in `src/renderer/services/peerMirror.ts`; `RemoteAskerContext`, `parseWireTranscript()`, `buildRemoteAskerKey()`, `parseWireAskerKey()` in `src/shared/crossAgentTypes.ts`; `cancelHostedConsults()` in `src/renderer/hooks/agent/useCrossAgentDispatch.ts`
- **A completion callback for a turn dispatched to a hosted agent (`--notify-on-complete`):** `feedHostedTurnToDispatchCallbacks()` in `src/main/dispatch-callbacks/hosted-turn-feed.ts`
- **What follows the end of a hosted agent's chat turn (Cue `agent.completed`, the Usage Dashboard):** `createHostedTurnEndFeed()` in `src/main/federation/hosted-turn-end.ts`
- **A save on a hosted agent that waits for its host and answers the reason (no toast):** `saveQueuedItemEdit()` in `src/renderer/services/queuedPrompt.ts`; `renameHostedTabSettled()` in `src/renderer/services/hostedTurns.ts`; `actOnMirroredAgentQuietly()` in `src/renderer/services/peerMirror.ts`
- **A hosted agent's History with this machine's Cue runs:** `withHostedCueRuns()`, `hostedCueScopeAgents()` in `src/main/utils/cue-history-merge.ts`
- **An agent's History across Move to Host and Move Back:** `withLocalHistoryOfHosted()`, `missingHistoryEntries()` in `src/shared/history.ts`; `HistoryManager.importEntries()` in `src/main/history-manager.ts`; `HistoryImporter.appendMissing()` in `src/shared/maestro-lib/turns/history.ts`
- **The peer mirror's store and record adapters (renderer):** `usePeerMirrorStore`, `reducePeerMirrorPush()` in `src/renderer/stores/peerMirrorStore.ts`; `mirrorTab()`, `mirrorLogEntry()`, `mirrorUsageStats()` in `src/renderer/utils/peerMirrorView.ts`
- **A loopback port for an SSH local forward:** `availableLocalPort()`, `waitForLocalPort()` in `src/shared/maestro-lib/client/local-port.ts`

#### Composer, queue, and transcript

- **Drawing a tab its host wrote outside a turn (`/skills`, `/history`):** `TRANSCRIPT_CHANGED_CHANNEL`, `transcriptChangedArgs()`, `parseTranscriptChangedFrame()` in `src/shared/maestro-lib/client/bridge-frames.ts`; `announceTranscriptChanged()` in `src/renderer/services/transcriptAnnounce.ts`
- **A hosted agent's `!command` on its host (one run, followed by reads):** `runHostedShellCommand()`, `stopHostedShellCommand()`, `startHostedShellFollowing()` in `src/renderer/services/hostedShellCommand.ts`; `createRuntimeShellCommands()` in `src/shared/maestro-lib/runtime/shell-commands.ts`
- **A queued message the host did not take in a Move to Host:** `queueAfterLift()` in `src/shared/maestro-lib/agents/lift-pointer.ts`; `AgentImportReceipt.refusedQueue` in `src/shared/maestro-lib/client/types.ts`
- **The settings a queued message carries to a host:** `queuedTurnOverrides()`, `withQueuedTurnOverrides()`, `queuedItemRunsReadOnly()` in `src/shared/queuedTurnSettings.ts`; `normalizeTurnOverrides()` in `src/shared/maestro-lib/client/types.ts`

#### Cross-agent consults

- **An `@mention` typed for a hosted agent (consulted here, the turn sent to its host):** `mentionTurnNotes()` in `src/renderer/services/crossAgentMentions.ts`; `queuedItemMentionPlan()`, `fireHostStartedMentions()` in `src/renderer/services/hostedQueuedTurn.ts`
- **Agent-only text a turn carries to a host (`agentContext`, `agentNotes`):** `readTurnAgentText()`, `MAX_TURN_AGENT_TEXT_CHARS`, `HOST_CAPABILITIES`, `parseHostCapabilities()` in `src/shared/maestro-lib/client/types.ts`; `withTurnAgentText()`, `appendAgentNotes()` in `src/shared/maestro-lib/turns/prompt.ts`
- **A hosted agent's hand-off (released when its host's turn ends):** `markHandoffSentToHost()`, `followHostedHandoffs()`, `hostedHandoffStep()`, `hostedHandoffTurn()`, `releaseHostedHandoff()`, `handoffSendBoundary()`, `deferHostedHandoff()` in `src/renderer/services/crossAgentHandoff.ts`
- **Whether a host-queued mention's own turn started:** `judgeUnnamedHostStart()`, `hostRanMessage()`, `HOST_QUEUE_START_GRACE_MS` in `src/renderer/services/crossAgentHandoff.ts`; `hostTabTurnStartedAt()` in `src/renderer/utils/hostedSession.ts`
- **Letting go of a consult that waits on a host start:** `pruneHostStartedMentions()`, `dropStoppedHostStartMentions()` in `src/renderer/services/hostedQueuedTurn.ts`; `noteSkippedMention()` in `src/renderer/services/crossAgentHandoff.ts`
- **Settling a waiting consult once its host answers a Stop:** `settleStoppedHostStartMentions()`, `HostStopToken` in `src/renderer/services/hostedQueuedTurn.ts`; `HostStopAnswer`, `STOP_QUEUE_READ_MS` in `src/shared/maestro-lib/client/peer-actions.ts`; `parseStoppedItemIds()` in `src/shared/turnInterrupt.ts`

#### Auto Run, Cue, Group Chat, Director's Notes

- **Hosted agents' History in Director's Notes:** `collectHostedHistory()`, `hasHostedAgents()` in `src/main/utils/director-notes-hosted-history.ts`; `hostedPeerAddress()` in `src/main/utils/hosted-agent-turn.ts`
- **Steering a hosted agent's Auto Run (its notes live on its host):** `createSteeringLedger()` in `src/shared/maestro-lib/runtime/autorun-steering.ts`; `refreshHostedSteering()`, `answerSteeringCommand()` in `src/renderer/services/autoRunSteering.ts`; `steerMirrorAutoRun()` in `src/renderer/services/peerMirror.ts`
- **A hosted steering note its host did not take:** `forgetHostedSteering()` in `src/renderer/services/autoRunSteering.ts`; `MirrorSteeringAnswer` in `src/renderer/services/peerMirror.ts`; `returnDraft()`, `takeReturnedDrafts()` in `src/renderer/stores/autoRunSteeringStore.ts`
