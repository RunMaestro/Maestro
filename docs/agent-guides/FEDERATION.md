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

| Scope      | Meaning                                                                                                | Examples                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `shared`   | On the host; every conductor sees it; the sync sends and takes it                                      | model, effort, nudge, env, working directory, tab name                                   |
| `personal` | Each conductor's own; sent with that conductor's messages as `TurnOverrides`, never stored on the host | a tab's model, effort, read-only, save to History; thinking display, Enter to send, star |
| `machine`  | Means something on one machine only; never sent                                                        | Left Bar group, SSH settings, the maestro-p binary path                                  |

The tables are `AGENT_PATCH_FEDERATION`, `TAB_PATCH_FEDERATION`, and `TURN_OVERRIDE_FIELDS` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`. They are `Record`s over `AgentPatchField`, `keyof TabPatch`, and `keyof TurnOverrides`, so a new field does not compile until someone decides its scope, and a test checks that every `shared` agent field is actually synced.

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
- **Does it start a turn?** The renderer routes hosted turns through `sendHostedTurn()`. The CLI routes a local hosted-agent ID through `liftedPeerTarget()`, and direct provider launch paths use the hosted launch guards. Station rows stay remote-only when `federationHostedAgents` is off or the host is unavailable. Existing unmarked rows keep their prior behavior when hosting is off.
- **Does it name another agent by id?** Ids differ across machines: a lifted agent's id on the host is not its local id (`liftedTo.agentId`). See the peers section below.
- **Does it remove transcript entries?** The host deletes them and writes their ids on the tab record (`deletedEntryIds`, see `withDeletedEntryIds()`). Every client filters them in `projectHostedSession()`. Never infer a delete from an entry missing from a host read: the read is a tail, and a desktop host persists only part of a tab. Message delete (`deleteTabMessage()`, the `delete-message` peer action) is the reference.

A station-created row stores its origin on the local pointer as `liftedTo.stationRemoteId`. This machine-only value binds the row to the SSH configuration ID. Use it with the exact `liftedTo.agentId` for station actions. Peer labels can change. Station rows use the normal hosted settings and turn overrides, and their host owns move and export operations.

## Linked stations

Station links live in the desktop profile, keyed by SSH configuration ID. The lifecycle owner reconciles membership only after local sessions have loaded successfully and `hostReportIsCurrent()` accepts the peer's full report. The shared hosted row builder creates missing pointers. Existing hosted rows retain their IDs and group assignments.

A hosted row uses its explicit station binding or previously confirmed host ID. An unbound legacy row resolves its saved Federation peer label. A current linked roster that lists the agent confirms that association, and the row saves the SSH ID for future renames. Competing label claims leave an unbound row outside the station group and suspend its hosted actions. When hosting is off, a lifted agent's sends wait for the return to complete. The return contacts the Federation owner, and subsequent SSH execution uses the agent's editable SSH configuration.

The renderer tracks pending creation, opening, close, and tab edits by SSH remote, host agent, and tab ID. Linking or unlinking a station keeps those operations on the same host. Closing a tab during creation can leave a close owed to the original host. Sync retries an uncertain owed close at most once per 30 seconds while a current roster still lists the tab. A current roster settles the retry when the tab had already been listed and is now absent, or when the host confirms the agent's removal.

Settings sync waits for a current report before applying changes in either direction. For a linked station, pending settings work and conflict decisions follow the SSH ID and host agent ID through label changes. Use the target printed by `maestro-cli federation conflicts` when resolving a conflict from the CLI.

Opening a host-owned History entry requires a current roster from its owning host. The History panel focuses the host's open tab or reopens a tab from the host's retained stack. For scoped requests the client requires the `scoped-tab-reopen` host capability before dispatch, and the host checks the native-session binding again. Unscoped tab reopen remains available on older hosts.

When a conversation has no matching open or retained tab, its entry stays in History and the panel shows a refusal.

A disconnect or removal of the SSH configuration leaves the last known rows in place. Unlink persists the local decision first so the next startup can finish cleanup if the session write was interrupted. Only station-created rows are removed. A desktop host excludes those rows from its CLI roster and lifecycle reports so reciprocal links cannot forward pointers as new agents.

Station-created rows show read-only SSH ownership in Edit Agent. Change their working directory on the owning station. Use **Unlink Station** to remove those rows from this desktop. Independently added or lifted rows keep their individual controls, including when a linked station displays them.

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

- The settings in `HOSTED_SETTINGS_NOT_YET_SYNCED` (extra directories, the Agent Resilience retry switches, Codex auto reset, parked env vars) have no host field yet.
- The mirror composer's model picker lists this machine's models; the mirror's Edit Agent uses the host's (it presents the agent as running over SSH on its remote).
- The Federation Settings Conflicts modal has no hotkey on purpose: it is reached from the conflicts toast, the command palette, and the menu, and only while conflicts exist.

## Verifying a change

Unit tests cover the pure pieces (`lift-settings-sync.test.ts`, `peer-actions.test.ts`, `liftedAgentSettingsSync.test.ts`). A change to what crosses the wire also needs one live run: a remote reachable over SSH running `maestro-cli host`, two conductors (two desktops, or a desktop and the CLI), a change on each, and a check that both see it and that the host's record (`maestro-cli show agent <peer:agent> --json`) holds it.
