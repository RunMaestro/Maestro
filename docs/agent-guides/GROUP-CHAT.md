<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# Group Chat System

The group chat system enables multi-agent collaboration through a hub-and-spoke architecture where a central moderator coordinates messages between the user and multiple AI participant agents.

## Architecture

### Hub-and-Spoke Model

```text
                  +-----------+
                  |   User    |
                  +-----+-----+
                        |
                  +-----v-----+
                  | Moderator |  (hub - read-only AI agent)
                  +-----+-----+
                   /    |    \
          +-------+  +--+--+  +-------+
          |Agent A|  |Agent B|  |Agent C|  (spokes - participant agents)
          +-------+  +-------+  +-------+
```

- **User** sends a message to the group chat
- **Moderator** (hub) receives the message, decides which agents to delegate to via `@mentions`, and synthesizes responses
- **Participants** (spokes) are AI agents that receive tasks from the moderator and respond with results
- The moderator reviews all responses and either delegates further or returns a final answer to the user

### Message Flow

1. User submits a message via the renderer
2. The IPC handler (`groupChat:sendToModerator`) calls `routeUserMessage()`
3. The router auto-adds any `@mentioned` agents not yet in the chat (matching against available Maestro sessions)
4. The message is appended to the pipe-delimited chat log
5. A moderator batch process is spawned. On the first turn (or when the provider does not support resume), it receives the full system prompt, participant list, chat history, and user message; on follow-up turns it resumes `moderatorAgentSessionId` with a compact delta prompt containing only unseen log entries
6. The moderator responds with `@mentions` targeting specific participants
7. The router extracts mentions and dispatches requests to each mentioned participant concurrently (`Promise.allSettled`), preserving the full handoff text verbatim with a one-line focus directive when 2+ participants are addressed
8. Each participant runs as its own agent process and responds (streaming sanitized text previews into the typing bubble while working)
9. When all pending participants have responded, a moderator synthesis round is spawned (resuming `moderatorAgentSessionId` with only the new responses when available)
10. The moderator reviews all responses and either delegates again or returns to the user

**The routing protocol is injected at runtime.** A participant process starts only
when the moderator response contains a literal `@AgentName` that resolves to that
participant. `MODERATOR_ROUTING_PROTOCOL` in `group-chat-router.ts` states this
contract in both initial and synthesis prompts. Keep it in the runtime prompt
builder rather than only in `group-chat-moderator-system.md`: bundled moderator
prompts are customizable, and an older customization must not silently lose a
functional routing requirement after an app update. Natural-language claims such
as "the agents were assigned" do not route work and must never be presented as a
successful handoff without the corresponding mentions. When a user turn explicitly
mentions participants, the router tracks the complete expected handoff. A response
that omits any addressed participant is withheld and retried once with a routing
correction. If the retry still lacks any required executable mention, the response
is rejected and the chat receives an explicit system error instead of a false or
partial handoff.

### Session Resume, Delta History, and Live Streaming

- **Moderator session resume:** When the moderator's provider supports `resumeArgs`, the router captures `moderatorAgentSessionId` from session announcements and resumes that provider session on follow-up routing and synthesis turns instead of starting cold every turn. If a resumed turn fails with `session_not_found`, the engine clears `moderatorAgentSessionId` and transparently retries once with a fresh session and full context (including saved image paths for the active round). Changing moderator config or agent resets the moderator session generation so delayed announcements or exits from stopped turns are ignored.
- **Delta history watermarks:** The engine tracks in-memory per-session chat-log watermarks for both the moderator and participants (`src/shared/maestro-lib/groupchat/router.ts`). Provisional watermarks advance only after a turn finishes cleanly (exit code 0 and no `agentError`), so failed spawns or crashes never drop unseen messages. Active staged workflows with recorded stage handoffs project history through `workflows.projectHistory()` instead of raw delta slicing. On a cold app restart (persisted session ID, empty in-memory watermark), `formatDeltaHistory()` falls back to the standard moderator history window (20 messages for routing, 30 for synthesis), and participants fall back to their standard 15-message history window (500 chars per entry) so unseen replies are preserved.
- **Compact resumed prompts (`src/shared/maestro-lib/groupchat/prompt-context.ts`):** `buildResumedModeratorTurnPrompt()` and `buildResumedSynthesisTurnPrompt()` send only unseen delta history, the live participant roster, active workflow stage context, and `MODERATOR_ROUTING_PROTOCOL` (delivering any customized `group-chat-moderator-synthesis` template on the first synthesis turn per session). `scopeMessageForParticipant()` keeps multi-participant handoffs verbatim and prepends a single focus line naming the target participant (including its matched GUID or alias when addressed indirectly). `stripUnusedAutoRunBoilerplate()` omits Auto Run authoring sections from resumed participant continuations when the participant has no Auto Run folder and the request does not mention Auto Run or playbooks.
- **Stat-validated log cache (`src/shared/maestro-lib/groupchat/log.ts`):** `readLog()` caches parsed `chat.log` entries keyed by `ino`, `size`, `mtimeNs`, and `ctimeNs`, while `appendToLog()` invalidates the cache entry so concurrent or same-length external writes never leave a stale prefix cached. Reads return cloned message objects so caller mutations cannot corrupt cached entries.
- **Inline live stream previews:** While a participant runs, raw stdout chunks flow into `GroupChatMessages.tsx` through `parsePeekOutput()` and `formatInlinePreviewLines()`, rendering only user-facing text inside the existing typing bubble (never thinking blocks or raw tool-call JSON).

## Data Model

### GroupChat

Defined in `src/shared/group-chat-types.ts` and `src/main/group-chat/group-chat-storage.ts`:

```typescript
interface GroupChat {
	id: string; // UUID
	name: string; // Display name (sanitized for filesystem)
	createdAt: number; // Timestamp
	updatedAt: number; // Timestamp
	moderatorAgentId: string; // e.g. 'claude-code'
	moderatorSessionId: string; // Session ID prefix for routing
	moderatorAgentSessionId?: string; // Agent session UUID for continuity
	moderatorConfig?: ModeratorConfig; // Custom path, args, env vars, model, SSH
	participants: GroupChatParticipant[];
	logPath: string; // Path to chat.log
	imagesDir: string; // Path to images/
	archived?: boolean;
	requireIdleParticipants?: boolean; // Undefined means ON - read via requiresIdleParticipants()
}
```

**Never test `requireIdleParticipants` directly.** Read it through
`requiresIdleParticipants(chat)` in `src/shared/group-chat-types.ts`, which
answers `true` for an undefined field. The default is ON, and chats created
before the setting existed carry no field at all, so a bare truthiness test opts
every one of them out of the safe behavior. The router, the create/edit modal,
and the info overlay all ask the same helper.

### GroupChatParticipant

```typescript
interface GroupChatParticipant {
	name: string; // Unique name within the chat
	agentId: string; // Agent type (e.g. 'claude-code')
	sessionId: string; // Internal process session ID for routing
	agentSessionId?: string; // Agent's conversation session ID for continuity
	addedAt: number;
	lastActivity?: number;
	lastSummary?: string;
	contextUsage?: number;
	color?: string; // Assigned color for UI
	tokenCount?: number;
	messageCount?: number;
	processingTimeMs?: number;
	totalCost?: number; // USD
	sshRemoteName?: string; // SSH remote display name
}
```

### GroupChatMessage

```typescript
interface GroupChatMessage {
	timestamp: string; // ISO 8601
	from: string; // 'user', 'moderator', or participant name
	content: string;
	readOnly?: boolean;
}
```

### GroupChatHistoryEntry

Stored in JSONL format for append-only activity tracking:

```typescript
interface GroupChatHistoryEntry {
	id: string;
	timestamp: number;
	summary: string; // One-sentence summary
	participantName: string;
	participantColor: string;
	type: 'delegation' | 'response' | 'synthesis' | 'error';
	elapsedTimeMs?: number;
	tokenCount?: number;
	cost?: number;
	fullResponse?: string;
}
```

### Chat State

```typescript
type GroupChatState = 'idle' | 'moderator-thinking' | 'agent-working';
```

## Staged Workflows

Staged workflows let the moderator turn one multi-phase request into an approval-gated sequence of serial, parallel, and Auto Run stages. They are transient coordination state for one group chat. For repeatable, event-driven automation, use a Maestro Cue pipeline instead. See [[CLAUDE-CUE.md]].

### Plan Format

The moderator proposes a workflow by emitting prose, a Mermaid diagram, and then one `maestro-plan` fenced block. A user may also send a valid block directly. The block contains JSON matching this schema:

```json
{
	"$schema": "https://json-schema.org/draft/2020-12/schema",
	"type": "object",
	"required": ["stages"],
	"properties": {
		"title": { "type": "string", "minLength": 1 },
		"notes": { "type": "string", "minLength": 1 },
		"stages": {
			"type": "array",
			"minItems": 1,
			"maxItems": 12,
			"items": {
				"type": "object",
				"required": ["name", "instruction"],
				"properties": {
					"id": { "type": "string", "minLength": 1 },
					"name": { "type": "string", "minLength": 1 },
					"agents": {
						"type": "array",
						"items": { "type": "string", "minLength": 1 }
					},
					"mode": { "enum": ["serial", "parallel"] },
					"instruction": { "type": "string", "minLength": 1 },
					"expects": { "type": "string", "minLength": 1 },
					"autoRun": {
						"type": "object",
						"required": ["participantName"],
						"properties": {
							"participantName": { "type": "string", "minLength": 1 },
							"filename": { "type": "string", "minLength": 1 }
						}
					}
				},
				"anyOf": [
					{
						"required": ["agents"],
						"properties": { "agents": { "minItems": 1 } }
					},
					{ "required": ["autoRun"] }
				]
			}
		}
	}
}
```

Each stage needs a name, an instruction, and either at least one agent or an `autoRun` target. Missing stage IDs become `stage-1`, `stage-2`, and so on. Missing modes become `serial`; `parallel` is retained only when the stage has at least two agents. `expects` and `notes` are optional. An `autoRun.filename` selects a specific document in the target participant's Auto Run folder.

Plan parsing is a control-plane boundary. The first `maestro-plan` block is extracted and validated before ordinary mention or Auto Run routing, so names and directives inside plan JSON cannot dispatch work. A valid plan enters `awaiting-approval`; it does not start a stage in the same turn.

### Control Directives

| Directive         | Sender    | Effect                                                                                                                                                                                      |
| ----------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `!go`             | User      | Approves a run in `awaiting-approval`, changes the first stage to `running`, and starts its moderator turn. Short approval phrases such as `go`, `start`, and `approved` use the same path. |
| `!cancel`         | User      | Cancels an active run: it becomes `aborted` and its artifacts are removed. A round already in flight finishes as an ordinary round. `cancel` and `never mind` use the same path.            |
| `!stage-complete` | Moderator | Completes the current stage. Prose following the directive becomes its handoff summary. The next stage starts automatically, or the run becomes `complete` after the final stage.           |
| `!stage-failed`   | Moderator | Marks the current stage `failed`, stores the following prose as the failure reason, and changes the run to `aborted`. No later stage starts.                                                |

`!stage-complete` and `!stage-failed` must appear on their own lines. Auto Run stages use a separate `!autorun @Participant:file.md` control line generated from the current stage. The Auto Run completion result returns as that stage's participant response, after which the moderator emits a stage directive in a later turn.

### Run State Machine

```mermaid
stateDiagram-v2
	[*] --> awaiting_approval: valid maestro-plan
	awaiting_approval --> running: !go
	awaiting_approval --> aborted: !cancel
	running --> running: !stage-complete and next stage
	running --> complete: !stage-complete on final stage
	running --> aborted: !stage-failed
	running --> aborted: !cancel, or the stage stalled past its nudges
	complete --> [*]
	aborted --> [*]
```

The workflow state machine is implemented as pure transitions. `createRun()` initializes every stage as `pending`. `approveRun()` marks the current stage `running`. `completeStage()` marks it `complete`, records or merges its handoff, advances the cursor, and either starts the next stage or ends the run. `failStage()` marks the current stage `failed` and aborts. `abortRun()` ends an active run without rewriting the current stage status.

`applyStageEdit()` in `workflow/stage-edit.ts` changes the stages that have not started: update, add, remove, or move one. It is op-based rather than a new stage list, so an edit applies to the run as it is now even when a stage advanced since the caller read it, and it checks each stage with the same `parseWorkflowStage()` a proposed plan goes through. A started stage is refused, because its agents already hold the old text. `runId` on the edit refuses one made against a plan that was replaced (stage IDs repeat between plans). The moderator prompt is rebuilt from the run each turn, so an edit needs no message to the moderator; the chat gets a system line that names the change.

A chat keeps its terminal `complete` or `aborted` run so the Stage Strip can show the last outcome. A new plan replaces it. Deleting or archiving the chat forgets it.

### Where It Runs

The workflow lives in the library engine, not a host: `src/shared/maestro-lib/groupchat/workflow/controller.ts` (`createGroupChatWorkflows()`), created by `createGroupChatEngine()`. The engine asks it at four points, so a desktop and a headless host (`maestro-cli host`) run the same workflow:

| Engine step                                    | Workflow call         | Effect                                                                                    |
| ---------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------- |
| `routeUserMessage`                             | `onUserMessage`       | A pasted plan or a cancel is consumed; an approval starts the run and the turn continues. |
| `routeModeratorResponse`, before routing       | `onModeratorResponse` | A plan becomes a waiting run; a stage directive ends the stage or the run.                |
| `routeModeratorResponse`, no participant began | `onIdleModeratorTurn` | A stalled stage gets up to `MAX_WORKFLOW_STAGE_NUDGES` (2) corrections, then aborts.      |
| `routeAgentResponse`                           | `recordStageResponse` | A stage reply becomes the stage's handoff (inline or artifact).                           |

Every moderator and synthesis prompt carries `promptSection(run)`: the planning fragment when no run is active (so the moderator knows it can propose a plan), the revision context while a plan waits, and the stage fragment plus plan and current-stage context while a stage runs.

A turn that times out does not end the run: the timeout notice tells the user to send another message, and the stage continues from there. Stop does not end it either, and neither does a headless host shutting down: the run survives so the user can continue it or cancel it. A stage whose Auto Run directive cannot start (no Auto Run folder, no such participant) fails at once, since asking again cannot fix it. A plan made in read-only mode carries `readOnly: true`, and an approval that names no mode (the Start button, the CLI) runs it read-only.

### Actions: UI and CLI

`runGroupChatWorkflowAction()` in `src/shared/maestro-lib/groupchat/workflow/actions.ts` is the one implementation of show, approve, cancel, dismiss, and edit-stage. An approval sends `go` the way the host sends a typed message, so it is queued behind earlier messages on the desktop and refused while the room works on a headless host.

| Surface                                            | Path                                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Stage Strip (Start, Discard, Cancel)               | `window.maestro.groupChat.workflowAction()` -> IPC `groupChat:workflowAction`                   |
| `maestro-cli group-chat workflow <chat>`           | Bridge `group_chat_workflow` (`--approve`, `--cancel`) -> `runDesktopGroupChatWorkflowAction()` |
| Stage Strip's stage list (edit, move, remove, add) | `workflowAction(id, 'edit-stage', edit)` -> the same IPC channel                                |
| `maestro-cli group-chat stage <chat> [stage]`      | Bridge `group_chat_workflow` with `action: 'edit-stage'` and `edit`                             |
| Headless host (`maestro-cli host`)                 | `group_chat_workflow` -> `client.groupChats.workflow()` in `runtime/group-chats.ts`             |
| Renderer updates                                   | `GroupChatEventSink.workflowRun` -> `groupChat:workflowRunChanged`                              |

### State and Artifact Lifetime

A chat's run is saved as `workflow-run.json` in its folder through the chat store (`loadWorkflowRun()`, `saveWorkflowRun()` in `src/shared/maestro-lib/groupchat/storage.ts`), so a restart resumes it. The headless runtime's write fence applies to it like any other chat write.

Participant output is measured in Unicode code points by `src/shared/maestro-lib/groupchat/workflow/handoff.ts`:

- Up to and including `HANDOFF_INLINE_MAX_CHARS`, currently 4000 characters, remains inline in the next moderator prompt.
- Larger output is written as Markdown and represented by a digest capped at `HANDOFF_DIGEST_CHARS`, currently 800 characters, plus its absolute file path.

Artifacts land at `<group-chats>/<groupChatId>/workflow-runs/<runId>/<stageId>/<participantName>-<hash>.md` (`writeWorkflowArtifact()`). Participant-derived filenames use `sanitizeGroupChatFileName()`. A run's directory is removed when it completes, fails, is cancelled or replaced, and when the chat is deleted or archived. The first read of a chat's run also removes every artifact directory no active run points at.

### Prompts and Customization

Two prompt fragments specialize the normal moderator prompt:

- `src/prompts/group-chat-workflow-planning.md` defines workflow detection, clarification, the plan schema, read-only planning, and the approval boundary.
- `src/prompts/group-chat-workflow-stage.md` scopes execution to the current stage, defines handoff behavior, requires exact Auto Run dispatch, and documents completion and failure directives.

Both are standard core prompts with IDs `group-chat-workflow-planning` and `group-chat-workflow-stage`. Customize them in Settings > Maestro Prompts under Group Chat. When inspecting the effective text from the command line, use `maestro-cli prompts get <id>` so a user customization is included. Customizations are stored in `userData/core-prompts-customizations.json` and override the bundled Markdown at runtime.

### Explicit Non-goals

- There are no code-enforced stage roster barriers. The moderator is the conductor; the router reports off-roster delegation and guards against silent stalls, but does not block a deliberate redirect.
- A workflow plan cannot be saved to `.maestro/cue.yaml` from Group Chat.
- Workflow plans do not become reusable pipeline artifacts. They are disposable plans for one conversation.
- Repeatable schedules, event triggers, and durable automation belong in a Maestro Cue pipeline. See [[CLAUDE-CUE.md]].

## Storage Layout

Each group chat lives in its own directory under `{userData}/group-chats/{id}/`:

```text
group-chats/
  {uuid}/
    metadata.json    # GroupChat object
    chat.log         # Pipe-delimited message log
    history.jsonl    # Activity history entries (one JSON per line)
    queue.json       # Pending sends (GroupChatQueueState), owned by main
    images/          # Image attachments
```

**Atomic writes**: All metadata updates use write-to-temp-then-rename to prevent corruption on crash.

**Write serialization**: A per-chat write queue (see `enqueueWrite()`) serializes concurrent metadata writes to prevent race conditions between the router, usage listener, and session-ID listener.

### Chat Log Format

Pipe-delimited with escape sequences:

```text
TIMESTAMP|FROM|CONTENT
TIMESTAMP|FROM|CONTENT|readOnly
```

Escaping rules (applied in order):

- `\` becomes `\\`
- `|` becomes `\|`
- newlines become `\n`

## Main Process Modules

All located in `src/main/group-chat/`:

### group-chat-router.ts

The central message routing engine. Key exports:

| Function                            | Purpose                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routeUserMessage()`                | Routes user message to moderator batch process. Auto-adds `@mentioned` sessions as participants. Builds the full prompt with system prompt, participant list, chat history, and user request. |
| `routeModeratorResponse()`          | Parses moderator output for `@mentions`, dispatches to participants, tracks pending responses                                                                                                 |
| `routeAgentResponse()`              | Handles participant response, logs it, emits to renderer                                                                                                                                      |
| `spawnModeratorSynthesis()`         | Spawns synthesis round after all participants respond                                                                                                                                         |
| `respawnParticipantWithRecovery()`  | Re-spawns a participant with recovery context after session loss                                                                                                                              |
| `extractMentions()`                 | Extracts `@Name` patterns from text, matches against participants                                                                                                                             |
| `markParticipantResponded()`        | Removes participant from pending set, returns true if last                                                                                                                                    |
| `noteGroupChatActivity()`           | Re-arms the silence budget for whichever turn owns a session id. Ignores anything that is not a group chat turn.                                                                              |
| `setModeratorResponseTimeout()`     | Arms the moderator's silence budget for a turn. Takes the process manager and the FULL spawned session id so the timeout can kill.                                                            |
| `queueDelegationUntilAgentIsFree()` | Parks a delegation until the target agent goes idle, then replays it (see the availability gate below)                                                                                        |

**Turn supervision is a silence budget, not a duration cap.** Every moderator and
participant turn is watched by a `createIdleWatchdog` (`src/main/utils/idle-watchdog.ts`):
10 minutes of SILENCE, plus a 30-minute ceiling for a turn that chatters without
finishing. The budget is restarted by `noteGroupChatActivity()`, which the
`group-chat-liveness-listener` calls on every chunk. Before this it was a plain
`setTimeout` armed at dispatch, which cannot tell a working agent from a wedged
one, so a participant was declared dead at ten minutes while emitting 19-41
events per minute.

A timeout **kills the process before reporting**. Telling the room the turn
failed while leaving the agent running means it goes on editing files and
committing under a chat that has moved on. The kill uses the full spawned
session id, never the prefix `getModeratorSessionId()` returns. An Auto Run
participant has no group chat process of its own, so nothing is killed there -
the user's own agent must never be taken down to settle a room.

**The moderator's roster.** `routeUserMessage()` lists every agent that is not yet a
participant under "Available Maestro Sessions", one line each from
`formatAvailableSessionLine()`: the mention, the provider, and the agent's group, marked
when it is that group's lead. Agents in a hidden group (or a group whose parent is hidden)
are left off. Hiding parks an agent and never bars it, so the user or the moderator can
still add one by `@mention`. The placement comes from `groupChatGroupLookup()` in
`src/shared/maestro-lib/groupchat/session-info.ts`, over `collectHiddenGroupIds()` and
`resolveGroupLeads()`, which both hosts (the desktop's `mapSessionsForMentions()` and the
headless runtime) call. A participant turn runs with its agent's own model, effort,
arguments, and environment, as the agent's tab does. It does not yet honor the agent's Run
On target (Local Models), because participant turns do not go through
`buildAgentLaunchPlan()`.

**Agent availability gate.** Before delegating (an `@mention` or an `!autorun`
directive), the router asks whether the target agent is already working. A
participant runs as its own process in the AGENT'S working directory, so handing
work to an agent the user is talking to directly puts two writers in one repo.
When `requiresIdleParticipants(chat)` is true, the delegation is **held rather
than dropped**: `queueDelegationUntilAgentIsFree()` parks it,
`reportQueuedForBusyAgents()` posts one system line naming everyone the turn is
waiting on (appended to the log as well as emitted, because the moderator reads
recent log lines as context), and the request is delivered the moment that agent
goes idle. Rules the implementation depends on:

- **Liveness comes from `isBusy` on `GroupChatSessionInfo`, computed by the
  session-lookup callback in `src/main/ipc/bootstrap/session-mention-mapper.ts`
  via `isAgentBusy()`
  (`src/main/utils/agent-busy.ts`).** The persisted session record cannot answer
  this: `useDebouncedPersistence` rewrites every session and tab to `state: 'idle'`
  on the way to disk, so a stored record always reads idle.
- **Unknown is not busy.** A participant with no matching Maestro agent cannot be
  probed and is never blocked, or a participant whose agent was renamed becomes
  permanently unreachable. `waitForAgentToFree()` applies the same rule: a session
  that vanishes mid-wait counts as free.
- **Event-driven wakeup with polling fallback.** "Busy" is a property of the whole agent (any AI tab, an Auto Run, a CLI run), so there is no single process exit that means "free now". `notifyGroupChatAgentIdle()` wakes waiting delegations immediately when an agent becomes idle, while the loop still re-reads the session callback every `QUEUED_DELEGATION_POLL_MS` (5s) as a safety fallback and gives up after `QUEUED_DELEGATION_MAX_WAIT_MS` (15 min) so a wedged agent cannot pin a room on `'agent-working'` forever.
- **The participant is registered as pending BEFORE the wait starts.** The room
  stays on `'agent-working'` and synthesis waits for a reply that has not been
  handed out yet. `trackPendingParticipant()` writes to whichever pending set is
  live, not just the one the originating turn created - a delegation held for
  minutes can land after a newer turn has taken over the room's set.
- **Waiters are cancelled, not cleared.** A poll loop has no timer handle, so
  `clearPendingParticipants()` calls `cancelQueuedDelegations()` to flip
  cancellation tokens; the loop returns `'cancelled'` on its next tick and
  delivers nothing into a stopped chat.
- **One report per turn, and it suppresses the generic retry notice.** A fan-out to
  three busy agents is one line, and the "no participants engaged" fallback stays
  quiet when a queued handoff already explained itself - two notices read as two
  unrelated failures.
- **Every dead-end path closes the turn out through `finishParticipantTurn()`**
  (response timeout, gave-up wait, failed delivery). Both callers have to answer
  "is the room still working?" the same way or the chat hangs.

Module-level callbacks set during initialization:

- `setGetSessionsCallback()` - Looks up available Maestro sessions for auto-add
- `setGetCustomEnvVarsCallback()` - Resolves per-agent env vars
- `setGetAgentConfigCallback()` - Resolves per-agent config (custom args, model, etc.)
- `setSshStore()` - Provides SSH store for remote execution

### group-chat-moderator.ts

Manages the moderator lifecycle:

| Function                | Purpose                                                              |
| ----------------------- | -------------------------------------------------------------------- |
| `spawnModerator()`      | Initializes session mapping, stores session ID prefix                |
| `sendToModerator()`     | Logs message and writes to moderator process                         |
| `killModerator()`       | Kills process, clears state, removes power block                     |
| `startSessionCleanup()` | Periodic cleanup of stale sessions (30min threshold, 10min interval) |
| `stopSessionCleanup()`  | Stops cleanup on shutdown                                            |

The moderator runs in **read-only mode** to prevent unintended modifications.

### group-chat-agent.ts

Manages participant agents:

| Function                        | Purpose                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `addParticipant()`              | Resolves agent config, spawns process, stores session mapping. Supports SSH wrapping via `wrapSpawnWithSsh()`. |
| `sendToParticipant()`           | Routes message to participant, logs as `moderator->{name}`                                                     |
| `removeParticipant()`           | Kills process, removes from storage                                                                            |
| `clearAllParticipantSessions()` | Kills all participant processes for a chat                                                                     |

Participants run with **read-write access** (not read-only) so they can make code changes.

### group-chat-queue.ts

The main process's ownership of each chat's pending sends. The rules themselves
are pure functions in `src/shared/groupChatQueueModel.ts`; this module adds the
file, the broadcast, and the send.

**Why main owns it.** The queue used to be a zustand array in the renderer, so
every client had its own. A message queued on a phone was invisible to the
desktop, died with the browser tab that held it, and was delivered only if that
one client happened to observe the moderator going idle. One queue per chat, in
main, is visible to every client and drained exactly once by the process that
actually knows when the moderator is free.

| Function                    | Purpose                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `installGroupChatQueue()`   | Injects the deps (broadcast, send, `postSystemMessage`, `isIdle`) from the handlers |
| `submitMessage()`           | MAIN decides: send now, or queue. A client's copy is too stale to decide            |
| `addToQueue()`              | Appends and schedules a drain                                                       |
| `getQueue()`                | The whole state, read through the same write chain                                  |
| `removeFromQueue()`         | Drops one item by id; refuses an item already in flight                             |
| `reorderQueue()`            | Moves an item, clamping a stale index instead of discarding the drag                |
| `resumeQueueFor()`          | Clears the pause and the failed mark on the head, then drains                       |
| `pauseQueueFor()`           | Holds the queue. Called by Stop All                                                 |
| `onModeratorStateChanged()` | The hook `emitStateChange` calls; only an idle transition releases the queue        |

**The one invariant:** a message the user typed is delivered, or it is still in
the queue with the chat paused and the user told why. There is no third outcome.
A failed send keeps the item, marks it, pauses the chat and posts a system
message; it is never retried unattended, because a cause that does not clear (the
Encore Feature switched off, a missing binary) would re-fire on every idle
forever.

**Three things that look like details and are not:**

- The whole read-modify-write runs inside the keyed write chain
  (`createKeyedWriteQueue`), not just the write. Serializing only the write still
  lets two callers compute changes from the same state and the second save erase
  the first caller's item.
- Completion and failure are recorded **by id**, never by position. A send is
  awaited and the queue can be edited while it is in flight, so "drop whatever is
  first now" discards a message the moderator never received.
- A queue restored from disk comes back **paused**, and a `sending` mark left in
  the file is stripped. Launching the app must not spawn a moderator just to
  flush a previous session, and a stale in-flight mark makes an item permanently
  un-removable.

An unreadable `queue.json` is renamed to `queue.json.corrupt-<timestamp>` and
reported, never quietly replaced with an empty queue - the next save would
otherwise erase what the user had waiting.

### group-chat-storage.ts

CRUD operations for group chat metadata:

| Function                      | Purpose                                                   |
| ----------------------------- | --------------------------------------------------------- |
| `createGroupChat()`           | Creates directory structure, metadata, empty log          |
| `loadGroupChat()`             | Reads and parses metadata.json                            |
| `listGroupChats()`            | Lists all group chat directories                          |
| `deleteGroupChat()`           | Removes directory with retry logic for Windows file locks |
| `updateGroupChat()`           | Partial update with write serialization                   |
| `addParticipantToChat()`      | Appends participant to metadata                           |
| `removeParticipantFromChat()` | Filters participant from metadata                         |
| `updateParticipant()`         | Updates participant stats (tokens, cost, etc.)            |
| `addGroupChatHistoryEntry()`  | Appends JSONL history entry                               |
| `getGroupChatHistory()`       | Reads and sorts history entries                           |

### group-chat-log.ts

Log file I/O:

| Function                                | Purpose                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `appendToLog()`                         | Escapes content and appends timestamped line                                                 |
| `readLog()`                             | Parses pipe-delimited log into `GroupChatMessage[]`                                          |
| `saveImage()`                           | Saves image buffer to images directory with UUID filename and extension whitelist validation |
| `escapeContent()` / `unescapeContent()` | Pipe-delimited escape handling                                                               |

### group-chat-config.ts

Shared configuration callbacks:

| Function                          | Purpose                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `setGetCustomShellPathCallback()` | Registers callback for Windows shell preference                                        |
| `getWindowsSpawnConfig()`         | Returns shell and stdin flags for Windows agent spawning. Skipped when SSH is enabled. |

### output-buffer.ts

Buffers streaming output from group chat processes:

- Uses chunked array storage for O(1) append performance
- Enforces `MAX_GROUP_CHAT_BUFFER_SIZE` to prevent memory exhaustion
- Buffer is released on process exit, then routed through the output parser

### output-parser.ts

Extracts text content from agent JSON/JSONL output:

- Uses registered per-agent output parsers (`getOutputParser()`)
- Falls back to generic extraction for unknown agent types
- Prefers `result` messages over streaming `text` chunks

### session-parser.ts

Parses group chat session IDs to extract `groupChatId` and `participantName`:

```text
group-chat-{groupChatId}-participant-{name}-{uuid|timestamp}
group-chat-{groupChatId}-participant-{name}-recovery-{timestamp}
```

Handles hyphenated participant names by matching against UUID or timestamp suffixes.

### session-recovery.ts

Detects and recovers from `session_not_found` errors:

1. `detectSessionNotFoundError()` - Checks output against error patterns
2. `buildRecoveryContext()` - Builds rich context from chat history, emphasizing the participant's own prior statements
3. `initiateSessionRecovery()` - Clears `agentSessionId` so next spawn uses a fresh session

## IPC Handlers

Registered in `src/main/ipc/handlers/groupChat.ts`. All handler names are prefixed with `groupChat:`.

### CRUD

| Handler             | Description                                               |
| ------------------- | --------------------------------------------------------- |
| `groupChat:create`  | Creates a new group chat with name and moderator agent ID |
| `groupChat:list`    | Lists all group chats                                     |
| `groupChat:load`    | Loads a single group chat by ID                           |
| `groupChat:delete`  | Deletes a group chat and all data                         |
| `groupChat:archive` | Archives a group chat (soft delete)                       |
| `groupChat:rename`  | Renames a group chat                                      |
| `groupChat:update`  | Updates group chat metadata (name, moderator config)      |

### Chat Operations

| Handler                     | Description                                 |
| --------------------------- | ------------------------------------------- |
| `groupChat:sendToModerator` | Routes a user message through the moderator |
| `groupChat:appendMessage`   | Appends a message to the chat log           |
| `groupChat:getMessages`     | Gets all messages from the chat log         |
| `groupChat:saveImage`       | Saves an image attachment                   |
| `groupChat:getImages`       | Lists saved image attachments for the chat  |

### Execution Queue

The queue lives in main, so every verb answers with the WHOLE state and main also
broadcasts it on `groupChat:queueState`. A client renders what it is told rather
than its own private copy.

| Handler                   | Description                                                              |
| ------------------------- | ------------------------------------------------------------------------ |
| `groupChat:submitMessage` | Hands a composed message to main, which decides whether to send or queue |
| `groupChat:getQueue`      | Returns the chat's `GroupChatQueueState`                                 |
| `groupChat:queueAdd`      | Appends an item without asking main to send it now                       |
| `groupChat:queueRemove`   | Drops an item by id; answers `{ state, refused }`                        |
| `groupChat:queueReorder`  | Moves an item to an index; answers `{ state, refused }`                  |
| `groupChat:queueResume`   | Clears the pause (and the failed mark on the head) and drains            |

### Moderator

| Handler                           | Description                                                                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groupChat:startModerator`        | Spawns the moderator agent                                                                                                                                                  |
| `groupChat:stopModerator`         | Kills the moderator                                                                                                                                                         |
| `groupChat:stopAll`               | Kills moderator + all participants, and PAUSES the queue (the send path auto-restarts a moderator, so without the pause the next queued item respawns what was just killed) |
| `groupChat:getModeratorSessionId` | Returns the moderator's provider session ID (if any)                                                                                                                        |
| `groupChat:reportAutoRunComplete` | Signal from an Auto Run batch run that it finished                                                                                                                          |

### Participants

| Handler                             | Description                                 |
| ----------------------------------- | ------------------------------------------- |
| `groupChat:addParticipant`          | Adds a participant agent                    |
| `groupChat:removeParticipant`       | Removes a participant                       |
| `groupChat:sendToParticipant`       | Sends a message to a specific participant   |
| `groupChat:resetParticipantContext` | Clears a participant's conversation context |

### History

| Handler                        | Description                                  |
| ------------------------------ | -------------------------------------------- |
| `groupChat:getHistory`         | Gets activity history entries                |
| `groupChat:addHistoryEntry`    | Appends a new history entry                  |
| `groupChat:deleteHistoryEntry` | Deletes a single history entry               |
| `groupChat:clearHistory`       | Clears all history                           |
| `groupChat:getHistoryFilePath` | Returns the on-disk path of the history file |

### Emitter System

The `groupChatEmitters` object provides real-time event broadcasting to the renderer:

| Emitter                   | Event                           | Purpose                    |
| ------------------------- | ------------------------------- | -------------------------- |
| `emitMessage`             | `groupChat:message`             | New message in chat        |
| `emitStateChange`         | `groupChat:stateChange`         | Chat state transition      |
| `emitParticipantsChanged` | `groupChat:participantsChanged` | Participant added/removed  |
| `emitModeratorUsage`      | `groupChat:moderatorUsage`      | Context/cost/token updates |
| `emitHistoryEntry`        | `groupChat:historyEntry`        | New history entry          |
| `emitParticipantState`    | `groupChat:participantState`    | Participant working/idle   |
| (queue broadcast)         | `groupChat:queueState`          | Whole pending-send queue   |

## Starting and Driving a Chat Remotely

`maestro-cli group-chat start|send|status|list|stop` (and the web/mobile client)
reach group chats over the WebSocket bridge. Main does not act on these
requests itself: it relays `remote:startGroupChat` and friends to the renderer,
because the renderer's `groupChatStore` is what the Left Bar draws and a chat
created behind its back would not show up until restart.

| Piece                                             | Role                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/cli/commands/group-chat.ts`                  | CLI verbs; resolves a chat by ID, ID prefix, or exact name                           |
| `src/renderer/hooks/remote/useRemoteGroupChat.ts` | Listeners for the five bridge requests; always answers exactly once                  |
| `src/renderer/services/remoteGroupChat.ts`        | Creates the chat (no focus change), sends the opening message, `stopGroupChatWork()` |
| `src/shared/groupChatRemote.ts`                   | Wire shapes, `toRemoteGroupChatState()`, `withParticipantMentions()`                 |

Participants are **not** added by ID. The opening message @mentions each one
(`withParticipantMentions()` prefixes any the brief did not already mention),
and the router's normal auto-add brings them in with their full agent config
(SSH remote, custom args, env). That requires each name to pick out one agent,
so a start whose participant shares a name with another agent is refused
rather than letting the router pick the first match.

A remote `send` is refused while the chat is busy: the desktop's execution
queue only serves the room on screen. Callers poll `status` and retry.

## Renderer Components

Located in `src/renderer/components/`:

| Component                   | Purpose                                                               |
| --------------------------- | --------------------------------------------------------------------- |
| `GroupChatPanel.tsx`        | Main panel displayed in the center workspace for an active group chat |
| `GroupChatMessages.tsx`     | Message list with sender attribution and colors                       |
| `GroupChatInput.tsx`        | User input area with `@mention` autocomplete                          |
| `GroupChatHeader.tsx`       | Chat name, state indicator, moderator controls                        |
| `GroupChatParticipants.tsx` | Participant list with stats and remove buttons                        |
| `GroupChatList.tsx`         | Left Bar list of group chats                                          |
| `GroupChatModal.tsx`        | Creation modal for new group chats                                    |
| `GroupChatRightPanel.tsx`   | Right panel with chat info and participants                           |
| `GroupChatInfoOverlay.tsx`  | Info overlay with chat metadata                                       |
| `GroupChatHistoryPanel.tsx` | Activity history timeline                                             |
| `ParticipantCard.tsx`       | Individual participant card with stats                                |
| `CreateGroupModal.tsx`      | Group creation dialog                                                 |
| `DeleteGroupChatModal.tsx`  | Deletion confirmation                                                 |
| `RenameGroupChatModal.tsx`  | Rename dialog                                                         |

### The queue on the renderer side

The renderer holds a MIRROR of each chat's pending sends and nothing more.

- **`groupChatQueues` in `groupChatStore`** is that mirror: a `Record<chatId, GroupChatQueueState>`, written from exactly two places - the `groupChat:queueState` broadcast, and the `getQueue` read a chat performs when it opens. Opening pulls from main rather than trusting whatever this client held, because a client can have been asleep, reloaded, or never seen the chat before. Both calls are optional-chained so a web client on an older preload still opens the room.
- **There is no drain.** `useGroupChatHandlers` used to send the head of the queue whenever it saw the moderator go idle. That only works while that one client is awake and watching: a phone that slept or reloaded left its messages queued forever, and two clients that both saw idle each sent the same item. Main drains it now.
- **Sending is a hand-off**, `groupChat:submitMessage`. The renderer does not branch on `groupChatState` to decide send-vs-queue - a client's copy is stale by the time it reads it, and a stale copy sends directly while items are already waiting, putting the newest message ahead of older ones. A rejection from that IPC call means main never saw the message and it is in no queue, which is a different outcome from a send that fails inside main (there the item is kept, marked, and the chat paused), so the notice tells the user to send it again.
- **Remove and reorder are addressed by item id.** `handleReorderGroupChatQueueItems` resolves the dragged row's index against the mirror and sends the id, because main is the authority and its list can have moved since this client rendered the row. Main answers `{ state, refused }`; a refusal only happens while an item is in flight, which the composer is already showing.
- **`GroupChatInput` adapts and renders.** It maps `GroupChatQueuedItem` onto the `QueuedItem` shape `QueuedItemsList` already speaks - the adaptation belongs here rather than teaching main a renderer type - and it draws the two states a mirror has to surface: a paused banner with a Resume button (a paused queue sends nothing, and messages sitting there with no explanation and no control is the failure), and a "Sending, cannot remove" line for the in-flight item.

## Symphony System

Symphony is a separate feature that connects Maestro users with open-source projects seeking contributions. It is not part of the group chat system, but shares some infrastructure:

- **Registry**: Hosted at `symphony-registry.json` in the Maestro GitHub repo. Contains registered repositories with categories, maintainer info, and active status.
- **Workflow**: Browse repositories, select an issue labeled `runmaestro.ai`, clone the repo, create a branch and draft PR, run Auto Run documents from the issue, then mark the PR as ready for review.
- **Types**: Defined in `src/shared/symphony-types.ts` - includes `SymphonyRegistry`, `SymphonyIssue`, `ActiveContribution`, `ContributorStats`, and `SymphonyState`.
- **Constants**: Defined in `src/shared/symphony-constants.ts` - registry URL, cache TTLs, branch/PR templates, category display info.
- **Session metadata**: Symphony sessions attach `SymphonySessionMetadata` to the agent session for cross-referencing contributions.

## Prompt Templates

Group chat uses four prompt templates from `src/prompts/`:

| File                                | Purpose                                                                                                                            | Template Variables                                                                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `group-chat-moderator-system.md`    | System prompt for the moderator. Instructs it to assist directly for simple tasks and delegate via `@mentions` for complex ones.   | `{{CONDUCTOR_PROFILE}}`                                                                                                                                                                |
| `group-chat-moderator-synthesis.md` | Synthesis prompt shown when reviewing agent responses. Moderator decides whether to continue delegating or summarize for the user. | None                                                                                                                                                                                   |
| `group-chat-participant.md`         | System prompt for participants. Instructs response format (overview first, then details).                                          | `{{GROUP_CHAT_NAME}}`, `{{PARTICIPANT_NAME}}`, `{{LOG_PATH}}`                                                                                                                          |
| `group-chat-participant-request.md` | Per-message prompt for participants with chat history and the moderator's request.                                                 | `{{PARTICIPANT_NAME}}`, `{{GROUP_CHAT_NAME}}`, `{{GROUP_CHAT_FOLDER}}`, `{{HISTORY_CONTEXT}}`, `{{MESSAGE}}`, `{{READ_ONLY_NOTE}}`, `{{READ_ONLY_LABEL}}`, `{{READ_ONLY_INSTRUCTION}}` |

## Key Source Files

| File                                                          | Purpose                                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `src/main/group-chat/group-chat-router.ts`                    | Message routing engine                                                         |
| `src/main/group-chat/group-chat-moderator.ts`                 | Moderator lifecycle management                                                 |
| `src/main/group-chat/group-chat-agent.ts`                     | Participant agent management                                                   |
| `src/main/group-chat/group-chat-storage.ts`                   | File-based CRUD with write serialization                                       |
| `src/main/group-chat/group-chat-log.ts`                       | Pipe-delimited log I/O                                                         |
| `src/main/group-chat/group-chat-config.ts`                    | Shared Windows spawn config                                                    |
| `src/main/group-chat/output-buffer.ts`                        | Streaming output buffering                                                     |
| `src/main/group-chat/output-parser.ts`                        | Agent JSON/JSONL text extraction                                               |
| `src/main/group-chat/session-parser.ts`                       | Session ID parsing                                                             |
| `src/shared/maestro-lib/groupchat/router.ts`                  | Shared routing engine (resume, delta watermarks, parallel fan-out, rounds)     |
| `src/shared/maestro-lib/groupchat/prompt-context.ts`          | Resumed delta prompt builders, focus directive, Auto Run boilerplate stripping |
| `src/shared/maestro-lib/groupchat/log.ts`                     | Stat-validated cached pipe-delimited log reader and writer                     |
| `src/shared/maestro-lib/groupchat/session-recovery.ts`        | Session-not-found recovery                                                     |
| `src/shared/maestro-lib/groupchat/workflow/controller.ts`     | The run inside a round: plans, approval, stages, nudges, handoffs, persistence |
| `src/shared/maestro-lib/groupchat/workflow/actions.ts`        | Show, approve, cancel, dismiss, and edit, shared by every host and surface     |
| `src/shared/maestro-lib/groupchat/workflow/stage-edit.ts`     | Changing the stages of a run that have not started                             |
| `src/shared/maestro-lib/groupchat/workflow/plan.ts`           | Workflow plan and control-directive parsing and validation                     |
| `src/shared/maestro-lib/groupchat/workflow/state.ts`          | Pure workflow run and stage state transitions                                  |
| `src/shared/maestro-lib/groupchat/workflow/handoff.ts`        | Unicode-aware handoff sizing, digesting, and prompt formatting                 |
| `src/shared/maestro-lib/groupchat/workflow/prompt-context.ts` | Active-plan, stage, and prior-handoff prompt context generation                |
| `src/main/group-chat/group-chat-workflow.ts`                  | The desktop's workflow actions (approval through the chat queue)               |
| `src/main/ipc/handlers/groupChat.ts`                          | IPC handler registration and emitters                                          |
| `src/shared/group-chat-types.ts`                              | Shared type definitions                                                        |
| `src/shared/symphony-types.ts`                                | Symphony type definitions                                                      |
| `src/shared/symphony-constants.ts`                            | Symphony constants                                                             |
| `src/prompts/group-chat-*.md`                                 | Prompt templates                                                               |

## Commonly-reimplemented functions: group chat and cross-agent consults

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Auto Run, Cue, Group Chat, Director's Notes

- **Starting a group chat `!autorun` participant's run:** `startGroupChatAutoRun()`, `groupChatAutoRunFailure()` in `src/renderer/services/groupChatAutoRun.ts`; `useGroupChatAutoRunTrigger()` in `src/renderer/hooks/groupChat/useGroupChatAutoRunTrigger.ts`
- **What a group chat does with a message it cannot send yet:** pure rules in `src/shared/groupChatQueueModel.ts`, driven by `src/main/group-chat/group-chat-queue.ts` (the queue is owned by MAIN; the renderer holds a mirror)
- **Refusing an image-bearing group chat send:** `moderatorImagesRefusal()`, `MODERATOR_CANNOT_READ_IMAGES_REASON` in `src/shared/maestro-lib/groupchat/image-gate.ts`
- **A group chat's staged workflow (plan, approval, stages, handoffs):** `createGroupChatWorkflows()` in `src/shared/maestro-lib/groupchat/workflow/controller.ts`; `runGroupChatWorkflowAction()` in `src/shared/maestro-lib/groupchat/workflow/actions.ts`; `saveWorkflowRun()` in `groupchat/storage.ts`
- **How much work happened in a group chat:** `computeGroupChatActivity(entries)` in `src/shared/groupChatActivity.ts` (never the first-to-last message span)
- **What a group chat, or one participant in it, has cost:** `computeGroupChatCosts(entries)`, `describeGroupChatCost()` in `src/shared/groupChatActivity.ts`, over `useGroupChatHistory()` in `src/renderer/hooks/groupChat/useGroupChatHistory.ts` (never `participant.totalCost`, the latest turn only)
- **Which agent a persisted group chat participant came from:** `findSessionForParticipantName(participantName, sessions)` in `src/shared/group-chat-types.ts`
- **Running a group chat or a consult with no desktop (rounds, `@participant`, `ask`):** `createRuntimeGroupChats()` in `src/shared/maestro-lib/runtime/group-chats.ts`, `createRuntimeConsults()` in `src/shared/maestro-lib/runtime/consults.ts`
- **Consulting another agent from a message (`@mention`):** `planCrossAgentMentions()`, `dispatchCrossAgentMentions()`, `dispatchCrossAgentMentionsForMessage()`, `queuedMentionFields()` in `src/renderer/services/crossAgentMentions.ts` (plan at submit, fire when the item is the agent's turn)
- **Holding a mentioning turn open until its consult replies:** `holdTurnForConsults()`, `settleConsultHold()`, `withConsultPendingNote()`, `consultPendingNoteText()`, `handoffPendingNoteText()`, `ConsultHoldSettings` in `src/renderer/services/crossAgentConsultHold.ts`
- **When a mention runs (parallel / consult first / hand-off):** `inferMentionTiming()`, `parseMentionRoutingField()`, `isMentionRouting()` in `src/shared/crossAgentContext.ts`; `armMentionHandoff()`, `releaseMentionHandoff()`, `dropMentionHandoffs()` in `src/renderer/services/crossAgentHandoff.ts`
- **An agent asking another agent (`maestro-cli ask`):** `runCrossAgentAsk()` in `src/renderer/services/crossAgentAsk.ts` (a question is `ask`, never `dispatch`)
- **Marking an agent's own hand-off in its transcript (`dispatch` / `ask` from its shell):** `readCallerIdentity()`, `callerMessageFields()`, `isSelfDispatch()` in `src/shared/agentDelegation.ts`; `recordAgentDelegation()`, `settleAgentDelegation()` in `src/renderer/services/agentDelegation.ts`
- **Running a consult (prompt, budgets, completion, Stop):** `createConsultService()` in `src/shared/maestro-lib/agents/consult.ts`
- **Capping an agent's hidden consult tabs:** `MAX_CONSULT_TABS_PER_AGENT`, `consultTabToReplace()`, `consultTabLastUsedAt()` in `src/shared/maestro-lib/agents/rules.ts`
- **Which agents a message mentions, and the `@` picker's rules:** `planMentions()`, `resolveMentionedTargetSessionIds()`, `buildAgentMentionSuggestions()` in `src/shared/maestro-lib/mentions/roster.ts`

#### Markdown, text, and fonts

- **A group chat's recent messages for a prompt:** `formatChatHistoryForPrompt(messages, { last, maxContentChars? })` in `src/main/group-chat/group-chat-log.ts`
