<!-- Verified 2026-11-14 against main (Usage Dashboard overhaul) -->

# Stats and Analytics System

The stats system tracks AI interaction metrics using a SQLite database with a singleton access pattern, migration-based schema evolution, and a comprehensive aggregation layer powering the Usage Dashboard.

## Architecture Overview

```text
Renderer (Usage Dashboard)        Main Process
+-----------------------+         +---------------------------+
| UsageDashboardModal   |  IPC    | IPC Handlers (stats.ts)   |
| SummaryCards          | ------> | getStatsDB() singleton    |
| ActivityHeatmap       |         | StatsDB class             |
| AgentUsageChart       |         |   +-- query-events.ts     |
| RadialActivityChart   |         |   +-- auto-run.ts         |
| SessionStats          |         |   +-- session-lifecycle.ts |
| ...charts...          | <------ |   +-- aggregations.ts     |
+-----------------------+ stats:  |   +-- usage-export.ts     |
                         updated  +---------------------------+
                         (table)
                                          |
                                    +-----v-----+
                                    | stats.db   |  (SQLite, WAL mode)
                                    +-----------+
```

## SQLite Database

### Location

```text
{userData}/stats.db
```

Uses WAL (Write-Ahead Logging) journal mode for better concurrent access.

### Tables

#### `query_events` (Migration v1)

Tracks individual AI query/response cycles:

| Column            | Type             | Description                                                                                                       |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`              | TEXT PK          | UUID                                                                                                              |
| `session_id`      | TEXT NOT NULL    | Maestro agent id (no tab part)                                                                                    |
| `agent_type`      | TEXT NOT NULL    | Agent type (e.g. `claude-code`)                                                                                   |
| `source`          | TEXT NOT NULL    | `'user'` or `'auto'` (Auto Run, or a chat turn Auto Drive started: `chatTurnStatsOrigin()`)                       |
| `auto_drive`      | INTEGER (v31)    | 1 when Auto Drive started the turn, else NULL. Set only with `'auto'`, so "was it delegated" needs `source` alone |
| `start_time`      | INTEGER NOT NULL | Unix timestamp (ms)                                                                                               |
| `duration`        | INTEGER NOT NULL | Duration in ms                                                                                                    |
| `project_path`    | TEXT             | Normalized project path                                                                                           |
| `tab_id`          | TEXT             | AI tab that issued the query                                                                                      |
| `is_remote`       | INTEGER          | SSH remote flag (added in v2)                                                                                     |
| `is_worktree`     | INTEGER          | Worktree agent flag (v5)                                                                                          |
| `user_name`       | TEXT             | Web Login sender (v12)                                                                                            |
| `run_on_endpoint` | TEXT             | model source the turn launched on: saved endpoint id, or `maestro-server` (v22)                                   |
| `run_on_model`    | TEXT             | The model that source ran, written WITH `run_on_endpoint` (v22)                                                   |
| `routed_tier`     | TEXT             | Tier Auto's router chose: `low`, `medium` or `high` (v22)                                                         |

`user_name` is the Web Login account that SENT the turn, and NULL means "nobody
was signed in" - a turn typed at the desktop, which is every turn while Web
Login is off. It is stamped by `stats:record-query` from what the spawn noted
(`resolveTurnActor`), never from the acting user at write time: the row is
written by the desktop renderer's exit listener even for a turn a browser sent.

The three v22 columns are the Models tab's only record of where an agent turn ran, and
`turnModelStatsFields({ runOn, auto })` in `src/shared/autoTurn.ts` shapes them for both writers of the
row (the renderer's exit listener and the Auto Run spawn). They are frozen at SEND from the tab's
`turnRunOnSource` and `turnAuto` stamps, never read from the live agent record, so a model source edited
mid-turn does not refile the turn. `run_on_endpoint` and `run_on_model` are written together or not at
all, and `routed_tier` is bound only when it is one of the three levels. NULL in all three means the turn
ran on the provider's own cloud, which is what the Models tab compares everything else against.
`routed_tier` is the router's ANSWER, not the launch: a session Auto kept on its model records the tier
and the place it stayed. `query_events` has one writer, the renderer, so a Cue run and a headless
`maestro-cli send` write no row on any model and are not counted there.

**Indexes**: `start_time`, `agent_type`, `source`, `session_id`, `project_path`, `is_remote`, `is_worktree`, `user_name`, compound `(start_time, agent_type)`, `(start_time, project_path)`, `(start_time, source)`, `(start_time, session_id)` (v14)

`session_id` is the Maestro agent id (`Session.id`), never a tab or process id,
so `COUNT(DISTINCT session_id)` is "agents with a query", which is what
`StatsAggregation.totalSessions` reports.

Note there is deliberately **no index on `tab_id` and no aggregation that groups by it**. The one consumer, the Usage Dashboard's per-tab breakdown (`UsageDashboard/TabBreakdown.tsx`), groups client-side over the rows `AgentDetailModal` has already fetched for a single agent via `getStats('all', { sessionId })`. That set is one agent's events, not the whole table, so it stays cheap and needs no new IPC. Reach for a real index only if something ever needs to query by tab across all agents.

#### `auto_run_sessions` (Migration v1)

Tracks complete Auto Run batch processing runs:

| Column            | Type             | Description                            |
| ----------------- | ---------------- | -------------------------------------- |
| `id`              | TEXT PK          | UUID                                   |
| `session_id`      | TEXT NOT NULL    | Maestro session ID                     |
| `agent_type`      | TEXT NOT NULL    | Agent type                             |
| `document_path`   | TEXT             | Path to Auto Run document              |
| `start_time`      | INTEGER NOT NULL | Unix timestamp (ms)                    |
| `duration`        | INTEGER NOT NULL | Duration in ms (updated on completion) |
| `tasks_total`     | INTEGER          | Total tasks in document                |
| `tasks_completed` | INTEGER          | Tasks completed (updated on end)       |
| `project_path`    | TEXT             | Project path                           |

**Indexes**: `start_time`

#### `auto_run_tasks` (Migration v1)

Tracks individual tasks within an Auto Run session:

| Column                | Type             | Description                        |
| --------------------- | ---------------- | ---------------------------------- |
| `id`                  | TEXT PK          | UUID                               |
| `auto_run_session_id` | TEXT NOT NULL FK | References `auto_run_sessions(id)` |
| `session_id`          | TEXT NOT NULL    | Maestro session ID                 |
| `agent_type`          | TEXT NOT NULL    | Agent type                         |
| `task_index`          | INTEGER NOT NULL | Task position in document          |
| `task_content`        | TEXT             | Task text content                  |
| `start_time`          | INTEGER NOT NULL | Unix timestamp (ms)                |
| `duration`            | INTEGER NOT NULL | Duration in ms                     |
| `success`             | INTEGER NOT NULL | 0 or 1                             |

**Indexes**: `auto_run_session_id`, `start_time`

#### `wizard_runs` (Migration v11, `active_ms` v13)

One row per Auto Run wizard conversation, powering the Wizard section of the dashboard's Auto Run tab:

| Column         | Type             | Description                                                |
| -------------- | ---------------- | ---------------------------------------------------------- |
| `id`           | TEXT PK          | UUID                                                       |
| `session_id`   | TEXT NOT NULL    | Maestro agent id (`'onboarding'` for the first-run wizard) |
| `agent_type`   | TEXT NOT NULL    | Agent type                                                 |
| `surface`      | TEXT NOT NULL    | `'inline'` (the `/wizard` command) or `'onboarding'`       |
| `mode`         | TEXT NOT NULL    | `'new'` or `'iterate'`                                     |
| `outcome`      | TEXT NOT NULL    | `'in-progress'`, `'generated'`, or `'abandoned'`           |
| `started_at`   | INTEGER NOT NULL | Unix timestamp (ms) the wizard opened                      |
| `ended_at`     | INTEGER NOT NULL | Unix timestamp (ms) of LAST ACTIVITY, not close            |
| `exchanges`    | INTEGER NOT NULL | User messages sent during the conversation                 |
| `documents`    | INTEGER NOT NULL | Auto Run documents produced                                |
| `tasks`        | INTEGER NOT NULL | Task checkboxes across those documents                     |
| `project_path` | TEXT             | Project path                                               |
| `active_ms`    | INTEGER          | Time actually spent in the wizard (v13; NULL = not timed)  |

**Indexes**: `started_at`, compound `(surface, started_at)`

Unlike every other table here, a row is written **repeatedly** - once per milestone (opened, each
exchange, documents written, closed), always under the same `id`, via `INSERT OR REPLACE`. The reason
is that the payoff (documents) and the close are separated by however long the user reads the result,
and many runs are never closed at all, so a single write at the end would lose whole runs.

Time spent is `active_ms`, never `ended_at - started_at`. A wizard tab can sit open for days, and the
open-to-close window once logged 26 hours for a 9-message run. `active_ms` is accrued gap by gap
between milestones: a gap while the agent works (a turn or a document generation) counts in full up
to 60 minutes, and a gap while the wizard waits on the user counts at most 5 minutes. Rows from before
v13 stay NULL rather than being backfilled from the window, and the dashboard leaves them out of time
totals. The renderer side of that state machine is `src/renderer/services/wizardStats.ts`.

#### `session_lifecycle` (Migration v3)

Tracks when an agent was created and deleted. Its one dashboard reader is the
Agent Overview's Agents Over Time chart (`AgentCountTrendChart`, via
`stats:get-session-lifecycle`), the only record of an agent that no longer
exists. The aggregation does not read it:

| Column         | Type                 | Description                       |
| -------------- | -------------------- | --------------------------------- |
| `id`           | TEXT PK              | UUID                              |
| `session_id`   | TEXT NOT NULL UNIQUE | Maestro agent id                  |
| `agent_type`   | TEXT NOT NULL        | Agent type                        |
| `project_path` | TEXT                 | Project path                      |
| `created_at`   | INTEGER NOT NULL     | Creation timestamp (ms)           |
| `closed_at`    | INTEGER              | Closure timestamp (ms)            |
| `duration`     | INTEGER              | Computed `closed_at - created_at` |
| `is_remote`    | INTEGER              | SSH remote flag                   |

**Indexes**: `created_at`, `agent_type`

#### `local_model_runs` (Migration v17, rebuilt v22)

One row per run that reached a model other than a provider's own. Written by the task router
(`src/main/stats/local-model-runs.ts`) and, for System One, by `recordSystemOneDecision()`:

| Column        | Type             | Description                                                                                 |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `id`          | TEXT PK          | UUID                                                                                        |
| `task_id`     | TEXT NOT NULL    | Local Models task (`agent:<verb>` for a request an agent sent System One)                   |
| `source_type` | TEXT NOT NULL    | `'local'`, `'endpoint'`, `'server'` or `'system-one'` (CHECK, widened v22)                  |
| `model_id`    | TEXT NOT NULL    | Catalog id, the server's model name, or the model a System One engine named                 |
| `endpoint_id` | TEXT             | Saved endpoint id, or the System One engine id. NULL for `local` and `server`               |
| `started_at`  | INTEGER NOT NULL | Unix timestamp (ms)                                                                         |
| `duration_ms` | INTEGER NOT NULL | Duration in ms. A failed run's duration is its timeout, so latency reads answered runs only |
| `outcome`     | TEXT NOT NULL    | `'ok'`, `'error'` or `'cancelled'`                                                          |
| `error_code`  | TEXT             | Classified failure (`timeout`, `network`, ...), NULL on success                             |
| `tokens_in`   | INTEGER          | Tokens read, when the source reports them                                                   |
| `tokens_out`  | INTEGER          | Tokens written, when the source reports them                                                |
| `agent_id`    | TEXT             | Agent the run was for, NULL when the caller knew none (v22)                                 |

**Indexes**: `started_at`, compound `(task_id, started_at)`, compound `(agent_id, started_at)`

`server` is one source however a run reached the Maestro model server: a task assigned to the
`maestro-server` endpoint, and a task assigned to a local model the running server already holds. A
`system-one` row exists for retention: `s1_decisions` is pruned at 30 days and the dashboard's ranges go
to all time. A decision answered from the cache, with no engine chosen, or decided by a local router
leaves no run, because the local model's own run is already filed under its real source.

Rows written before v22 are not relabeled. A run on the model server recorded earlier stays
`endpoint` with `endpoint_id = 'maestro-server'`, and `modelUsageRunSource()` in
`src/shared/local-models/model-usage.ts` reads that as the server.

The v22 migration rebuilds the table, because SQLite cannot alter a CHECK constraint. `rebuildLocalModelRuns`
creates `local_model_runs_rebuild`, copies every row by named column, compares the two row counts and
throws on a mismatch, drops the old table, renames the new one into place and recreates the indexes, all
inside the runner's one transaction. `CREATE_LOCAL_MODEL_RUNS_SQL` is the current shape, so a fresh database
has nothing to rebuild.

#### `proxy_requests` (Migration v18; `routed_to` v19, provider counts v23, telemetry v24, holdout test v29, pricing v30)

One row per model request the Maestro token proxy carried that held a message list. Written by
`recordProxyRequest()` (`src/main/stats/proxy-requests.ts`) from `proxyRequestFromLog()`:

| Column                                                                      | Type             | Description                                                                                           |
| --------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `id`                                                                        | TEXT PK          | UUID                                                                                                  |
| `agent_id`                                                                  | TEXT             | Agent the base URL named, NULL for a launch outside the app                                           |
| `route`, `kind`                                                             | TEXT NOT NULL    | Route prefix (`anthropic`, `openai`, `chatgpt`) and the API the request spoke                         |
| `mode`                                                                      | TEXT NOT NULL    | `'passthrough'` or `'compress'` (CHECK). Both compress modes are stored as `compress`                 |
| `started_at`, `duration_ms`                                                 | INTEGER NOT NULL | Unix timestamp (ms) and end-to-end duration                                                           |
| `status`                                                                    | INTEGER NOT NULL | HTTP status sent to the client, 0 when none was                                                       |
| `outcome`                                                                   | TEXT NOT NULL    | `completed`, `client-aborted` or `upstream-failed`                                                    |
| `request_bytes`, `sent_bytes`, `response_bytes`                             | INTEGER NOT NULL | Body bytes received, sent on, and returned                                                            |
| `original_tokens`, `sent_tokens`                                            | INTEGER          | Estimates (characters / 4). NULL unless the proxy read the body                                       |
| `added_latency_ms`                                                          | INTEGER          | Time the request was held. NULL is unknown, left out of means and percentiles                         |
| `blocks_compressed`, `cache_hits`                                           | INTEGER NOT NULL | Blocks sent shortened; verdicts reused from Maestro's cache (not provider prompt-cache use)           |
| `compressor_counts`, `new_blocks`                                           | TEXT (JSON)      | Per-compressor counts; blocks shortened for the first time in this request                            |
| `skip_reason`                                                               | TEXT             | Why a compress mode body went out as it arrived. Open text; `TOKEN_PROXY_SKIP_REASONS` for this build |
| `routed_to`                                                                 | TEXT             | Local Models target a background request was sent to (v19)                                            |
| `provider_input_tokens`, `provider_cache_read_tokens`                       | INTEGER          | What the provider counted (v23). NULL when the answer named none                                      |
| `provider_cache_write_tokens`, `provider_output_tokens`                     | INTEGER          | A class the answer did not name is stored as 0; reportedness says which were given                    |
| `effective_mode`                                                            | TEXT             | The mode in force: `passthrough`, `compress` or `compress-early` (v24)                                |
| `blocks_protected`                                                          | INTEGER          | Left out because the result is recent or carries the cache breakpoint (v24)                           |
| `blocks_vetoed_failed`, `blocks_vetoed_recovery`, `blocks_vetoed_retrieval` | INTEGER          | Left out because the result failed, was a recovery command's output, or was retrieved text (v24)      |
| `blocks_candidates`, `blocks_below_threshold`                               | INTEGER          | Blocks eligible for a verdict; those under the size threshold (v24)                                   |
| `blocks_kept`, `blocks_store_failed`, `blocks_model_failed`                 | INTEGER          | Kept whole; left alone because the cache failed; model summary failed (v24)                           |
| `provider_input_reportedness`, `provider_cache_read_reportedness`           | TEXT             | `reported`, `derived`, `not-applicable` or `unreported` for each provider count (v24)                 |
| `provider_cache_write_reportedness`, `provider_output_reportedness`         | TEXT             | The same, for cache writes and output (v24)                                                           |
| `conversation_key`                                                          | TEXT             | A hash of the client's conversation id (v29)                                                          |
| `holdout_arm`, `holdout_touched`                                            | TEXT, INTEGER    | The holdout test: `compressed` or `held-out`, and 1 when the request held something to shorten (v29)  |
| `provider_model`, `provider_cache_write_1h_tokens`                          | TEXT, INTEGER    | The model that answered; the 1-hour part of its cache write (v30). NULL is unknown                    |

**Indexes**: `started_at`, compound `(agent_id, started_at)`

The fourteen v24 columns are `ProxyRequest.effectiveMode`, `blockCounts` (one column per count, the
three vetoes included) and `providerUsageReportedness` (one column per class). **NULL is unknown,
never zero.** The migration adds them bare: no DEFAULT, no CHECK, no index and no backfill, so a row
written before v24 is unknown in all fourteen. `effective_mode` is deliberately not filled from `mode`
(a stored `compress` is `compress` or `compress-early`) or from the agent's current setting, which
may have changed since the request. The nine counts are written together or not at all, so
`COUNT(blocks_candidates)` is the number of requests with counts; a counted request that found
nothing holds 0, and `SUM` over rows that hold none is NULL, not 0. The text columns are open like
`skip_reason`: a reader treats a value it does not recognize as unknown. A provider token column with
no `*_reportedness` was written before reportedness was tracked and reads as `legacy` through
`proxyProviderClassReading()`.

**Who fills them.** `proxyRequestFromLog()` in `src/main/local-models/proxy/request-stats.ts` maps a
request log entry to a row and `recordProxyRequest()` writes it; `recordTokenProxyRequest()` runs the
mapping inside its guard, after the statistics gate, so no fault of the mapping can reach the
server's close handler.

- `effective_mode` is the log entry's own `mode`, stated for every recorded request, passthrough
  included.
- The nine counts come from the compressor's `CompressRequestStats` (`protected` is counted by
  `compressRequestBody()`: per tool result, its text spans minus its eligible ones, so it is 0 in
  early mode). They exist only for a request the proxy read, shortened as the row says and forwarded
  as the compressor decided. A passthrough request, a request a background target answered and a
  request forwarded as it arrived (any `skip_reason`) have none. Counts that break
  `proxyBlockCountsProblem()` are not stored and are reported once, to the log and to Sentry.
- **A request forwarded as it arrived credits no reduction in any column**, including a failure
  after the compressor had returned: `blocks_compressed` and `cache_hits` are 0, there are no
  `new_blocks` or `compressor_counts`, and `sent_tokens` equals `original_tokens` when the original
  is known. How long the request was held stays, as a measure of time and not of savings. The
  server's catch path drops the attempt from its log for the same reason.
- The four `*_reportedness` columns come from the provider's answer, through
  `createProviderUsageReader()` (`src/main/local-models/proxy/response-usage.ts`), which records how
  each class got its number: `reported` (the answer named it, a named zero included), `derived`
  (OpenAI's uncached input, its prompt total minus its cached tokens, which needs both),
  `not-applicable` (OpenAI has no cache-write class) or `unreported` (the answer did not name it, and
  the token column holds a default 0 that says nothing). An OpenAI prompt total with no cache detail
  is stored as neither uncached input nor a cache read. The mapping writes the four with the four
  provider tokens or not at all, and an answer that names no class leaves all eight NULL.
- The INSERT is built from one typed column map, and the telemetry column names come from
  `ADD_PROXY_REQUEST_TELEMETRY_COLUMNS`, so a column added to the schema must be supplied by the
  writer to compile. `proxy-requests-telemetry.test.ts` checks that a row which states everything
  fills every column of the real table.

#### `refusal_events` (Migration v27)

One row per refused turn: `reason` (`model-declined` or `permission-refused`), `outcome`
(`recovered`, `side-stepped`, `side-step-failed`, `standing`), the agent, provider, surface, model
and category. It never holds the prompt, the answer or the provider's explanation: `RefusalEvent`
has no field for them.

- **Main writes it when the turn ends.** The process manager emits `turn-refused` for every refused
  turn, and `setupRefusalListener()` files it. Cue spawns outside the process manager and records
  its own. A runtime with no desktop writes through `StatsRecorder.recordRefusal()`.
- **A recovered refusal is a row and not a failure.** `model-refusal`, which the chat acts on, is
  still sent only for a refusal that stood.
- **Whoever side-steps a refusal updates its row**: the renderer for a chat tab
  (`stats:set-refusal-outcome`), `settleRefusal()` for a turn with no tab. The insert is `OR IGNORE`, so a repeat never undoes that.
- **The rate** divides refusals by turns on the surfaces whose turns are counted (chat, Auto Run,
  Cue), from `_meta.refusals_since` (the first whole local day after it: that day's earlier turns ran unwatched)
  on. Both sides use the time the turn started, so a turn that crosses midnight stays on one day. Group Chat, consults and Maestro's own work have counts only.
- **Past refusals are imported, never found on their own.** `startRefusalImport()` in
  `src/main/stats/refusal-import.ts` runs on a person's request only. It takes turns from before
  `_meta.refusals_since`, so an import is always a count and never in a rate. Row ids are
  `import-<prompt id>`: a resumed session can copy a refusal's notice without its message, so the
  message id alone would count that turn twice. All rows are written at the end, in one step.
- **`permission-refused` has no writer yet.** The table, the export, the CLI and the tab read it. A
  Cue run sets it through `CueRunResult.refusal`.

#### `auto_drive_events` (Migration v26)

One row per finished turn Auto Drive looked at, written by the renderer's
`services/autoDrive.ts` once the outcome is known. A turn is not recorded when
Auto Drive is off or its model is Off. The Activity tab and
`maestro-cli stats-activity` both total the rows with `summarizeAutoDriveEvents()`
(`src/shared/autoDriveStats.ts`):

| Column       | Type             | Description                                                                            |
| ------------ | ---------------- | -------------------------------------------------------------------------------------- |
| `id`         | TEXT PK          | UUID                                                                                   |
| `session_id` | TEXT NOT NULL    | Maestro agent id                                                                       |
| `agent_type` | TEXT NOT NULL    | Provider of the turn                                                                   |
| `outcome`    | TEXT NOT NULL    | `sent`, `left`, `no-question`, `held`, `limit`, `superseded`, `unavailable` (no CHECK) |
| `decided_at` | INTEGER NOT NULL | Time of the outcome (ms)                                                               |

**Indexes**: `decided_at`

#### `_migrations`

Migration tracking table:

| Column          | Type             | Description                |
| --------------- | ---------------- | -------------------------- |
| `version`       | INTEGER PK       | Migration version number   |
| `description`   | TEXT NOT NULL    | Human-readable description |
| `applied_at`    | INTEGER NOT NULL | Application timestamp (ms) |
| `status`        | TEXT NOT NULL    | `'success'` or `'failed'`  |
| `error_message` | TEXT             | Error details if failed    |

#### `_meta`

Internal key-value storage (e.g., last VACUUM timestamp):

| Column  | Type          | Description   |
| ------- | ------------- | ------------- |
| `key`   | TEXT PK       | Setting key   |
| `value` | TEXT NOT NULL | Setting value |

## Singleton Pattern

The `StatsDB` instance is managed via `src/main/stats/singleton.ts`:

```typescript
// Get or create the singleton instance
const db = getStatsDB();

// Initialize on app startup (inside app.whenReady)
initializeStatsDB();

// Close on app shutdown (inside quit handler)
closeStatsDB();
```

The singleton is lazy-initialized on first call to `getStatsDB()`. The `StatsDB` class constructor sets the database path to `{userData}/stats.db`. The `initialize()` method handles:

1. Directory creation
2. Corruption detection and recovery (integrity check, backup restore), recorded
   for the renderer's one-shot notice (see Integrity and Recovery)
3. WAL mode enablement
4. Migration execution
5. Daily backup creation (keeps 7 days)
6. Weekly VACUUM scheduling (only if DB exceeds 100MB with free space to give back)

## Migration System

Defined in `src/main/stats/migrations.ts`. Migrations are sequential and recorded in the `_migrations` table. The current schema version is stored in SQLite's `user_version` pragma.

| Version | Description                                                                                                                |
| ------- | -------------------------------------------------------------------------------------------------------------------------- |
| v1      | Initial schema: `query_events`, `auto_run_sessions`, `auto_run_tasks`                                                      |
| v2      | Add `is_remote` column to `query_events` for SSH tracking                                                                  |
| v3      | Add `session_lifecycle` table                                                                                              |
| v4      | Add compound indexes on `query_events` for dashboard performance                                                           |
| v5      | Add `is_worktree` column to `query_events` and `session_lifecycle`                                                         |
| v6      | Add `image_annotations` table                                                                                              |
| v7      | Add `shortcut_usage_daily` table                                                                                           |
| v8      | Add `multi_window_usage_daily` table                                                                                       |
| v9      | Add per-turn token and cost columns to `query_events`                                                                      |
| v10     | Add `resilience_events` table                                                                                              |
| v11     | Add `wizard_runs` table                                                                                                    |
| v12     | Add `user_name` column to `query_events` for Web Login attribution                                                         |
| v13     | Add `active_ms` column to `wizard_runs`                                                                                    |
| v14     | Add `shortcut_usage_by_id` and the `(start_time, session_id)` index                                                        |
| v15     | Add `kind` column to `auto_run_sessions` (goal-driven vs spec-driven)                                                      |
| v16     | Add `token_speed_hourly` (token speed timed off the live stream)                                                           |
| v17     | Add `local_model_runs` table for Local Models task router runs                                                             |
| v18     | Add `proxy_requests` table for the Maestro token proxy                                                                     |
| v19     | Add `routed_to` column to `proxy_requests`                                                                                 |
| v20     | Add `s1_decisions` table for the System One decision ledger                                                                |
| v21     | Add `tab_id` and `cached` columns to `s1_decisions`                                                                        |
| v22     | Rebuild `local_model_runs` (wider `source_type`, `agent_id`); add model source and `routed_tier` columns to `query_events` |
| v23     | Add the provider's token counts (`provider_*_tokens`) to `proxy_requests`                                                  |
| v24     | Add `effective_mode`, block counts and provider reportedness to `proxy_requests`                                           |
| v25     | Add `activity_counters` table                                                                                              |
| v26     | Add `auto_drive_events` table                                                                                              |
| v27     | Add `refusal_events` table, and stamp `_meta.refusals_since`                                                               |
| v28     | Add `pianola_events` table                                                                                                 |
| v29     | Add the conversation and holdout test columns to `proxy_requests`                                                          |
| v30     | Add the answering model and the 1-hour cache write to `proxy_requests`                                                     |
| v31     | Add `auto_drive` to `query_events`, and mark past Auto Drive turns from the sends in `auto_drive_events`                   |

To add a new migration:

1. Create a `migrateVN()` function in `migrations.ts`
2. Add it to the `getMigrations()` array
3. Update `STATS_DB_VERSION` in `src/shared/stats-types.ts`
4. A column added to a table an earlier migration created goes into that table's `CREATE` statement in
   `schema.ts` too, because a fresh database runs the old migration with the current definition. The new
   body adds a column only when `hasColumn()` says it is missing, and the entry declares `isApplied`, so a
   database another branch stamped past your version still gets it.

## Shared Types

Defined in `src/shared/stats-types.ts` (used by both main process and renderer):

### Event Types

```typescript
interface QueryEvent {
	id: string;
	sessionId: string;
	agentType: string;
	source: 'user' | 'auto';
	startTime: number;
	duration: number;
	projectPath?: string;
	tabId?: string;
	isRemote?: boolean;
}

interface AutoRunSession {
	id: string;
	sessionId: string;
	agentType: string;
	documentPath?: string;
	startTime: number;
	duration: number;
	tasksTotal?: number;
	tasksCompleted?: number;
	projectPath?: string;
}

interface AutoRunTask {
	id: string;
	autoRunSessionId: string;
	sessionId: string;
	agentType: string;
	taskIndex: number;
	taskContent?: string;
	startTime: number;
	duration: number;
	success: boolean;
}

interface SessionLifecycleEvent {
	id: string;
	sessionId: string;
	agentType: string;
	projectPath?: string;
	createdAt: number;
	closedAt?: number;
	duration?: number;
	isRemote?: boolean;
}
```

### Query Types

```typescript
type StatsTimeRange = 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all';

interface StatsFilters {
	agentType?: string;
	source?: 'user' | 'auto';
	projectPath?: string;
	sessionId?: string;
}
```

### Aggregation Type

`StatsAggregation` is the contract between `aggregations.ts` and every dashboard
panel. The fields that are easy to misread:

```typescript
interface StatsAggregation {
	totalQueries: number;
	totalDuration: number;
	avgDuration: number;
	queryDurationPercentiles: DurationPercentiles;
	queryDurationPercentilesByAgent: Record<string, DurationPercentiles>;
	autoRunTaskDurationPercentiles: DurationPercentiles;
	byAgent: Record<string, { count: number; duration: number }>;
	bySource: { user: number; auto: number };
	// GAP-FILLED: one row per local day from window.startYmd to window.endYmd
	byDay: Array<{ date: string; count: number; duration: number }>;
	// Sparse: (local day, hour) cells with at least one query
	byDayHour: Array<{ date: string; hour: number; count: number; duration: number }>;
	// The range's first local day (All Time: day of the first query, or today) and today
	window: { startYmd: string; endYmd: string };
	earliestQueryAt: number | null; // first query ever, any range
	streak: { current: number; longest: number }; // over ALL history, not the range
	byLocation: { local: number; remote: number };
	byHour: Array<{ hour: number; count: number; duration: number }>; // sparse
	totalSessions: number; // distinct AGENTS with at least one query in range
	byAgentByDay: Record<string, Array<{ date: string; count: number; duration: number }>>; // sparse
	bySessionByDay: Record<string, Array<{ date: string; count: number; duration: number }>>; // sparse
	bySessionSource: Record<string, { user: number; auto: number }>;
	bySessionLastQuery: Record<string, number>;
	bySessionTokens: Record<string, SessionTokenTotals>; // agents with no priced row omitted
	worktreeQueries: number;
	parentQueries: number;
	// Per provider, from the is_worktree flag on each row (NULL counts as parent)
	byAgentWorktree: Record<string, { worktree: Slice; parent: Slice }>;
	imageAnnotations: number;
	prompts: PromptCadence; // interactive turns only, same calendar window
}
```

### Token Proxy Telemetry Types

`ProxyRequest` is one `proxy_requests` row. The telemetry contract adds optional facts that older rows do not have. **Absent means unknown, never zero.**

| Field                       | Meaning                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                      | Whether the proxy read and shortened the body. Both compress modes are stored as `compress` (the column and its CHECK constraint are unchanged).                                                                                                                                                                 |
| `effectiveMode`             | The mode in force: `passthrough`, `compress` or `compress-early`. Absent on a row written before it existed. Never inferred from the agent's current setting.                                                                                                                                                    |
| `blockCounts`               | What compress mode did with each block of tool-result text: `protected`, `vetoed` (`failed`, `recovery`, `retrieval`), `candidates`, `belowThreshold`, `kept`, `storeFailed`, `modelFailed`. Counts only.                                                                                                        |
| `skipReason`                | Why the body was forwarded unread. One of `TOKEN_PROXY_SKIP_REASONS`.                                                                                                                                                                                                                                            |
| `cacheHits`                 | Verdict reuse from Maestro's compression cache. Not provider prompt-cache usage (`providerCacheReadTokens`).                                                                                                                                                                                                     |
| `providerUsageReportedness` | How each provider count got its number: `reported`, `derived`, `not-applicable` or `unreported`, per class (`input`, `cacheRead`, `cacheWrite`, `output`). Absent on a row written before it was tracked: its provider numbers are `legacy` (unknown), not reported. Read it with `proxyProviderClassReading()`. |

Stored by migration v24 (see the `proxy_requests` table above): `effectiveMode` is `effective_mode`, `blockCounts` is
the nine `blocks_*` columns, and `providerUsageReportedness` is the four `provider_*_reportedness` columns. A row
that predates v24 is NULL in all of them.

A figure drawn from rows is one of three kinds (`ProxyEvidenceKind`): `measured`, `estimate` (characters / 4: `originalTokens`, `sentTokens`) or `opportunity` (never stored). The kinds are never added into one savings number, except in the net savings, which take the cost of measured cache rewrites from the estimated value of the text left out. Build figures with `proxyFigure()` and total them only with `addProxyFigures()`; see "How sure a token proxy figure is" in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md).

Reads of a compressed block's original are not row facts. `TokenProxyRecoveryObservations` counts them in memory for the life of the process, split by caller: the reads the MCP handler made for `retrieve_compressed_original`, and every other read (actor unknown). Do not store them in a row or add them to a range total.

### Token Proxy Effectiveness (one range)

`getProxyRequestUsage(db, range)` in `src/main/stats/proxy-requests.ts` answers totals by agent, effective mode (`byMode`) and stored provider route (`byRoute`), plus `effectiveness` (`ProxyRequestUsage`). The added fields are optional on the wire, because an older desktop does not send them. One call feeds the Settings Gateway section (`TokenProxyReport.usage`), the Usage Dashboard (`ModelUsage.proxy`) and the CLI, so a new surface reads these fields and never runs a query of its own.

| Field                           | Holds                                                                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `byMode`                        | The totals per effective mode. Requests whose row states no mode are one group with `effectiveMode: null`.                                                                    |
| `byRoute`                       | The totals per stored provider route. Unknown future route strings stay intact; these are transport routes, not an inference from current agent settings.                     |
| `effectiveness.traffic`         | `carried`, `read`, `skipped`, `shortened` requests and `blocksShortened`. Counts of rows, so never unknown.                                                                   |
| `effectiveness.blocks`          | `coverage` (requests with counts, out of the requests read) and `counts` (the nine block counts summed, plus `shortened`, `verdictReuse`, `requestsWithCandidates`), or null. |
| `effectiveness.skips`           | Requests forwarded without the compressor's result, by `TOKEN_PROXY_SKIP_REASONS`; `unrecognized` for a reason another build wrote.                                           |
| `effectiveness.latency`         | `timed` and `untimed` requests, and the `DurationPercentiles` of the timed ones once there are `PROXY_LATENCY_MIN_SAMPLES`; else a reason.                                    |
| `effectiveness.algorithms`      | Blocks and requests per algorithm, with `uniqueBlocks`.                                                                                                                       |
| `effectiveness.providerClasses` | Per provider class: the measured `tokens` (a `ProxyFigure`) and the requests by `ProxyProviderClassReading`.                                                                  |
| `effectiveness.trend`           | Per local calendar day that has a request: requests, requests read, token estimates, blocks shortened.                                                                        |

Rules a reader of these fields needs:

- **One scan for the cuts.** The per-agent totals, `byMode`, `byRoute` and the grand total are rolled up from one `GROUP BY agent_id, effective_mode, route` scan, so each cut adds up to the total. `getProxyEffectiveness(db, startTime)` in `src/main/stats/proxy-effectiveness.ts` reads one scan grouped by skip reason (traffic, counts, skips and provider readings) and three more for what a roll-up cannot give: the algorithms (each distinct JSON cell is parsed once), the timings (percentiles need the values) and the days. Add a column to a scan before you add a scan.
- **A historical mode stays unknown.** A row from before v24 has no `effective_mode`, and it is `effectiveMode: null`, a stored passthrough row included. The stored `mode` is not a fallback (a stored `compress` is either compress mode) and neither is the agent's setting today. A mode text this build does not know reads the same way (`asTokenProxyRequestMode()`).
- **Counts have coverage.** `blocks.coverage.counted` is `COUNT(blocks_candidates)`, the requests the compressor ran on since v24, out of the requests read. `counts` is null when none is counted, and then the counts are unknown, not zero. Every number in `counts` covers the counted requests only, so `candidates = belowThreshold + storeFailed + kept + shortened` holds for the sums. A request read before v24 is in `traffic` and `blocksShortened`, and not in `counts`.
- **Verdict reuse is not the provider's cache.** `blocks.counts.verdictReuse` is Maestro's compression cache. `providerClasses.cacheRead` is the provider's prompt cache. They are different facts: never add them.
- **Provider classes are summed where measured.** A class's `tokens` sums the requests whose reading is `reported` or `derived`, and is unknown when none is. `rows` counts every reading, and the six add up to the requests. `totals.provider` still adds the stored numbers for compatibility: it includes default zeros and legacy numbers, so it is not a measured total.
- **Algorithms overlap.** A block that several algorithms shortened is listed under each of them. The `blocks` of `algorithms.algorithms` add up to more than `uniqueBlocks` then. Never add them to get blocks.
- **Latency needs samples, and a mean says how many.** The distribution is `percentilesFromSorted()` over the requests with a processing time. It is withheld below `PROXY_LATENCY_MIN_SAMPLES` (`insufficient-samples`), a display policy: 30 samples do not make p95 or p99 stable. A request that was read and has no time is `untimed` and is left out. `avgAddedLatencyMs` divides by the timed requests and is 0 when none is, which reads the same as a measured 0 ms. `timedRequests` on the total, each agent and each mode is the sample of its mean, so 0 there means "no time", not "0 ms". The `latency` block speaks for the whole range. A reader that shows a mean must show it against `timedRequests`.
- **Days are local.** `trend` uses SQLite `localtime`, the boundary of every per-day stat, and lists only the days that have a request. The first day of a rolling range (week, month) is partial. A chart that wants one slot per day lays the days out itself (`proxyTrendView()` in `ModelUsage/modelUsageView.ts`), with a gap, never a 0, for a day with no request body read.
- **The reader needs the v24 columns**, as the writer does. A database whose v24 migration failed cannot be read until the next start applies it.

### Saying the Token Proxy Report

A surface does not word `ProxyRequestUsage` itself. `src/shared/local-models/token-proxy-report.ts` turns it into `{ label, text }` lines, and the Settings Gateway card, the Usage Dashboard and `maestro-cli models proxy status` / `stats models` print those lines (see "Saying the token proxy report" in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md)). The rules a new line must keep:

- **Say the coverage with the count.** `90 of 100 read requests counted`, `1.2M tokens on 100 of 120 requests`. A count without its denominator is not stated.
- **Unknown is a word, not a 0.** A mean added latency is read against `timedRequests` (`describeAddedLatency()`): no timed request is `unknown`, a measured zero is `0 ms`, and an older desktop's mean without its sample is `(sample unknown)`. A mode a row never stated is `not recorded`. A provider class nobody reported is `unknown`, with the other requests named by reading.
- **The old provider sums are not classes.** `totals.provider` adds stored numbers, defaults included. Without `effectiveness` it is printed as `Stored sums` of unknown provenance under its own note; it is never called reported or derived.
- **Days are the series behind the totals.** `describeProxyTrend()` says each day with the same `describeTokensSaved()` as the totals, lists the latest `PROXY_TREND_TEXT_DAYS` (7) and leaves the rest to `effectiveness.trend` in the JSON. The first day of a rolling range is partial, and `TOKEN_PROXY_TREND_NOTE` says so.
- **A widget does not word a number.** The Usage Dashboard draws the range with widgets (`StatCardGrid`, `MultiLineChart`, `TypeBreakdown`, `AgentActivityBars`) and says each figure through the functions above: the reduction by `describeTokensSaved()`, the mean by `describeAddedLatency()` with the sentence of `describeProxyLatency()` under it, the first lines of the report by `describeProxyHandling()`, the provider's classes by `describeProviderUsage()` under `describeProviderUsageNote()`, and the algorithm cohort by `describeProxyAlgorithmCohort()`. A figure keeps its denominator on screen, and counts that overlap are never drawn as shares.
- **Recovery is not a range.** `TokenProxyReport.recovery` is a count of the app's life (`getTokenProxyRecoveryObservations()`). It is printed in its own section, never inside a range, and never subtracted from the tokens saved. The retrieve tool is apart from other reads (actor unknown), receipt by a model is unknown, and a return lowers neither the tokens saved nor the net savings.
- **Observations have one view.** `TokenProxyReport.recovery` and `readOpportunities` are drawn by `<TokenProxyObservations>` (`src/renderer/components/shared/`), which says them through `describeProxyRecovery()`, `describeProxyOpportunities()` and `describeOpportunityPreview()`. The Settings Gateway card and the Models record mount that one component, under a title that names the scope (since the app started, not part of the range); do not word a count of them in a surface. A reason, kind or route this build does not know is shown as stored.
- **Diagnostics are the same lines as the CLI.** The Gateway card's Diagnostics disclosure is `describeProxyEffectiveness()` plus the latest days of `describeProxyTrend()`: it adds no count of its own, so an observed skip or a partial range reads in the words `maestro-cli models proxy status` prints. Modes and provider routes are rows of the totals table (`describeProxyMode()`, `describeProxyRoute()`), which keeps a route this build does not know under its stored name.
- **Money is the net savings, and nothing else.** `netSavings` is said by `describeProxyNetSavings()` under `TOKEN_PROXY_NET_SAVINGS_NOTE`, and its headline by `describeProxyNetSavingsFigure()` with `describeProxyNetSavingsScope()`. A loss keeps its sign, no measured request is `unknown`, and the shortened requests it leaves out are counted beside it. No other line holds a dollar figure.
- **No quality.** No quality check exists, and no figure counts the extra requests or longer answers that shortening led to. `TOKEN_PROXY_RESULTS_NOT_EVALUATED_NOTE` is said wherever a saving is shown.

Per-entity day series (`byAgentByDay`, `bySessionByDay`) stay sparse. To draw one
on a time axis, fill it over `window` with `fillDaySeries()` /
`localDaysBetween()` from `src/shared/daySeries.ts`; never plot sparse rows by
index, which squeezes idle days out of the chart.

Every bounded range is CALENDAR-ALIGNED: `getTimeRangeStart()` in
`src/shared/statsTimeRange.ts` returns local midnight N-1 days before today
(`STATS_RANGE_DAYS`), so "Last 7 days" is seven whole local days, today included,
and every day bucket is a full day. There is no retention: All Time is
everything since the stats database was created (or last reset after
corruption), and `earliestQueryAt` says when that was.

## IPC Handlers

Registered in `src/main/ipc/handlers/stats.ts`. Every handler that STARTS a
record checks `statsCollectionEnabled` and records nothing when it is off.
Handlers that only finish an existing record (`stats:end-autorun`,
`stats:record-session-closed`) do not check it: a run or agent that began while
collection was on must still be closed, or it would be left with a zero
duration forever.

### Recording

| Handler                         | Description                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| `stats:record-query`            | Buffer a `QueryEvent` (see Broadcast for when it is announced).                     |
| `stats:start-autorun`           | Insert an `AutoRunSession` with `duration: 0`. Returns the ID.                      |
| `stats:end-autorun`             | Update an `AutoRunSession` with final `duration` and `tasksCompleted`.              |
| `stats:record-task`             | Insert an `AutoRunTask` for a completed task within an Auto Run.                    |
| `stats:record-session-created`  | Insert a `SessionLifecycleEvent` (session launched).                                |
| `stats:record-session-closed`   | Update `SessionLifecycleEvent` with `closedAt` and computed `duration`.             |
| `stats:record-resilience`       | Insert a resolved Agent Resilience outage.                                          |
| `stats:record-auto-drive`       | Insert what became of one turn Auto Drive looked at.                                |
| `stats:set-refusal-outcome`     | Say what became of a refusal main recorded (side-stepped, or it failed).            |
| `stats:start-refusal-import`    | Start an import of past refusals; returns its state at once (`RefusalImportState`). |
| `stats:get-refusal-import`      | The state of the running or last import.                                            |
| `stats:cancel-refusal-import`   | Stop the running import; nothing is written.                                        |
| `stats:get-refusals`            | The Refusals tab's summary (`summarizeRefusals()`), rate included.                  |
| `stats:record-wizard-run`       | Upsert one Auto Run wizard run (every milestone).                                   |
| `stats:record-shortcut-usage`   | Bump the day's (and the shortcut's) firing counter.                                 |
| `stats:record-image-annotation` | Insert an image annotation save.                                                    |

### Querying

| Handler                       | Description                                                         |
| ----------------------------- | ------------------------------------------------------------------- |
| `stats:get-stats`             | Get `QueryEvent[]` with time range and optional filters             |
| `stats:get-autorun-sessions`  | Get `AutoRunSession[]` within a time range                          |
| `stats:get-autorun-tasks`     | Get `AutoRunTask[]` for a specific Auto Run session                 |
| `stats:get-aggregation`       | Get `StatsAggregation` for a time range (used by dashboard)         |
| `stats:get-session-lifecycle` | Get `SessionLifecycleEvent[]` within a time range                   |
| `stats:get-model-usage`       | Get the `ModelUsage` record for a range (the Models tab; see below) |

The first query ever recorded is `StatsAggregation.earliestQueryAt`; there is no
separate read for it.

### Data Management

| Handler                             | Description                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `stats:export`                      | Export every stats table, token usage, and Cue runs for a range as JSON or a CSV zip |
| `stats:get-database-size`           | Get the database file size in bytes                                                  |
| `stats:get-initialization-result`   | What opening the DB had to do to a damaged file (null when it opened cleanly)        |
| `stats:clear-initialization-result` | Forget that result once the renderer has shown it                                    |

There is no cleanup handler: nothing prunes the stats database. The export logic
lives in `usage-export.ts` (shared with `maestro-cli stats-export`), and the
delegation merge in `usage-dashboard-reads.ts`.

### Model usage (`getModelUsage`)

What every model other than a provider's own did over a range. One record, one aggregation, three readers:
the Usage Dashboard's **Models** tab, `maestro-cli stats models`, and the WS message `get_model_usage`.

| Layer       | Symbol                                                                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Aggregation | `getModelUsage(db, range, names)` in `src/main/stats/model-usage.ts` (`StatsDB.getModelUsage`)                                                              |
| Service     | `readModelUsage(range)` in `src/main/local-models/model-usage.ts`                                                                                           |
| Types       | `ModelUsage` and the naming rules in `src/shared/local-models/model-usage.ts`                                                                               |
| IPC / WS    | `stats:get-model-usage`, `window.maestro.stats.getModelUsage(range)`, `get_model_usage` answered as `model_usage`                                           |
| CLI         | `maestro-cli stats models [--range day\|week\|month\|quarter\|year\|all] [--json]`                                                                          |
| Renderer    | `useModelUsage(range)` in `src/renderer/hooks/stats/useModelUsage.ts`, drawn by `<ModelUsageStats>` in `src/renderer/components/UsageDashboard/ModelUsage/` |

`useModelUsage` is the tab's one fetch owner: it returns `usage`, `loadedAt`, `loading`, `error` and `reload`.
`loadedAt` is the moment the last successful read answered, and it is the only freshness the record has
(`ModelUsage.since` is where the range starts). A failed background refresh keeps the record and its time, a
failed foreground read or a range change clears both, and `reload` keeps both on screen until the new answer lands.

`readModelUsage` is the one function the IPC channel and the WS message both call. It checks the range
with `isStatsTimeRange()` (no range reads the week) and hands the aggregation the names only the app
knows: the saved endpoints, the OpenJev URL and agent names. The record has six blocks:

| Block       | Reads                                                | Holds                                                                                |
| ----------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `totals`    | the other blocks                                     | requests, tokens, errors, and the on-this-machine share                              |
| `sources`   | `local_model_runs`, `query_events`, `proxy_requests` | one row per source: kind, location, units, tokens, errors, latency                   |
| `byTask`    | `local_model_runs`                                   | per task, with where each ran                                                        |
| `byAgent`   | `local_model_runs`, `query_events`                   | any agent that used another model; the tab shows `turns > 0` as model source         |
| `systemOne` | `s1_decisions`, `query_events`                       | outcome split per task and engine, Auto's `routedTiers`, `coversRange`               |
| `proxy`     | `proxy_requests`                                     | totals, `byMode` and `effectiveness` from `getProxyRequestUsage()`, estimates marked |

Rules a new reader of the record needs:

- **Each table is scanned once.** SQLite has no percentile function, so each scan is `ORDER BY` its duration
  column and every distribution (per source, task, agent and System One task) is sliced from that one pass
  with `percentilesFromSorted()`. Do not add a second query for a new percentile. `proxy_requests` is the
  exception: `getProxyRequestUsage()` reads it in a few scans of its own (see "Token Proxy Effectiveness")
  besides the routed-request scan.
- **Three units, kept apart.** A source counts `runs` (one model call), `turns` (one agent turn) and `routed`
  (one background request the proxy sent to a Local Models target). `requests` is their sum, so never
  divide tokens by it. `modelUsageSourceLatency()` names the unit a latency is in: a request when the source
  answered model calls, a turn only when it has none on record.
- **Latency is answered work only.** A failed run's duration is its timeout.
- **A provider's own cloud is a source kind** (`provider:<agent type>`) from `query_events` rows with no model source
  source. `errors` is always 0 there, because `query_events` records no outcome, and cache tokens are
  `cachedTokensIn`, never folded into `tokensIn`.
- **Where work ran is decided per model, never per source.** `modelUsageRunsHere(ref, model, names)` is
  three-valued, and an endpoint's models answer through `endpointModelRunsHere()`: one Ollama runs its own
  models and its cloud's, and a loopback proxy can be marked `forwardsToCloud`. A source carries the sum as
  `onDeviceRequests` and `onDeviceTokens`, which the totals add up, and `location`: `mixed` when its models
  disagree. An endpoint that was removed, or OpenJev with no URL, is `unknown` (never remote) and counts as 0.
  Location is derived at read time from the endpoints as saved now, so no row stores it.
- **The System One block reads the 30-day ledger.** `coversRange` is false for quarter, year and all, and the
  tab says so. `routedTiers` comes from `query_events` and covers the whole range.
- **There is no cost per source.** `systemOne.costUsd` is the only cost. There is no per-day block: a trend
  chart adds a `byDay` to `ModelUsage`, not a second query.
- **A WS failure replies under its own type with `success: false` and the request id.** `ctx.sendError`
  sends an `error` message with no id, which the CLI client cannot match, so it would wait out its timeout.

The tab renders above the dashboard's "no query yet" gate, with Tokens and Shortcuts, because a housekeeping
run on a local model leaves no `query_events` row. `getSectionsForViewMode('models')` returns `[]` like Cue:
the blocks come from the panel's own fetch, not the shared aggregation.

### Broadcast

Every write broadcasts `stats:updated` with the `StatsTable` it touched as the
event argument (`'query_events'`, `'auto_run'`, `'session_lifecycle'`,
`'shortcut_usage'`, `'image_annotations'`, `'wizard_runs'`, `'resilience'`, `'auto_drive'`,
`'refusals'`), to
EVERY window (`BrowserWindow.getAllWindows()`, since any window can open the
dashboard) and to web-desktop bridge clients.

Query events are buffered (`query-events-buffer.ts`, flushed every 500ms or 50
events), so `stats:record-query` does not broadcast. The buffer's flush listener
announces `'query_events'` once the batch is COMMITTED, so a panel refetching on
the event reads the new rows instead of racing the flush timer.

On the renderer side, `useDashboardResource(key, fetcher, operation, { tables })`
refetches only for the tables a panel reads and collapses a burst into one
trailing refetch (`DASHBOARD_RESOURCE_DEBOUNCE_MS`).

## Query Patterns

### Aggregation Queries

`getAggregatedStats()` in `src/main/stats/aggregations.ts` runs a handful of
grouped passes and rolls each up in JS:

| Pass              | SQL shape                                                                  | Feeds                                                                                                        |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| bounds            | `MIN(start_time)` overall and for `source != 'auto'`                       | `earliestQueryAt`, All Time `window`, prompt window                                                          |
| activity cube     | `GROUP BY` local day, hour, provider, source, remote, worktree             | totals, `byAgent`, `bySource`, `byLocation`, `byDay`, `byDayHour`, `byHour`, `byAgentByDay`, worktree splits |
| per agent         | `GROUP BY session_id`, local day, source (+ token sums, `MAX(start_time)`) | `totalSessions`, `bySessionByDay`, `bySessionSource`, `bySessionLastQuery`, `bySessionTokens`                |
| query percentiles | `ROW_NUMBER() OVER (...)` overall and per provider                         | `queryDurationPercentiles*` (only the rows at a percentile rank come back)                                   |
| task percentiles  | same, over `auto_run_tasks`                                                | `autoRunTaskDurationPercentiles`                                                                             |
| prompt times      | `start_time` of non-auto rows in the window (one column)                   | `prompts` (gaps between prompts need raw timestamps)                                                         |
| active days       | `SELECT DISTINCT` local day, all history (skipped for All Time)            | `streak`                                                                                                     |
| image annotations | `COUNT(*)`                                                                 | `imageAnnotations`                                                                                           |

Every range-scoped pass binds `start_time >= getTimeRangeStart(range)`. The
percentile SQL picks the same ranks `percentileOfSorted()` does
(`min(n - 1, floor(p / 100 * n))`), and the JS side hands them to
`percentilesFromSorted()` in a sparse array, so the index rule lives in one
place.

### Memo

The result is memoized per range in the main process and reused until the
database changes or the local day rolls over. The key is
`total_changes()` (moves on every write through this connection: the query
buffer flush, Auto Run, everything) plus `PRAGMA data_version` (moves when
another connection commits, such as a repair script) plus today's date. A new
connection (startup, corruption recovery) or `StatsDB.close()` drops it. The
all-history streak is cached once per key and shared by every range.

### Statement Caching

The `StatementCache` class (in `utils.ts`) caches prepared statements per SQL string to avoid re-preparing on every call. Caches are cleared when the database is closed; the aggregation's cache also clears itself when it sees a different connection.

### Performance Monitoring

Optional performance metrics track timing for each sub-query:

- Enabled via `setPerformanceLoggingEnabled(true)`
- Logs warnings when aggregation exceeds `PERFORMANCE_THRESHOLDS.DASHBOARD_LOAD`
- Last 100 metrics retained for analysis

## Integrity and Recovery

### Corruption Detection

On startup, the database runs `PRAGMA integrity_check`. If corruption is detected:

1. The corrupted database is moved to `stats.db.corrupted.{timestamp}`
2. Available backups are tested for integrity
3. The most recent valid backup is restored
4. If no backup is valid, a fresh database is created
5. `StatsDB.getInitializationResult()` records what happened (`describeRecovery()`
   builds the message). The renderer's lifecycle-owner window reads it through
   `stats:get-initialization-result` on startup, shows a sticky "Usage Statistics
   Reset" toast, and clears it, so a reset is never silent.

### Backup System

- **Daily backups**: Created on startup if none exists for today (`stats.db.daily.YYYY-MM-DD`). Last 7 days retained.
- **On-demand backups**: Via `backupDatabase()` (`stats.db.backup.{timestamp}`)
- **Safe backup copy**: Runs `PRAGMA wal_checkpoint(TRUNCATE)` before copying to ensure all WAL content is flushed

### VACUUM

- Runs weekly (tracked via `_meta` table `last_vacuum_at` key)
- Only triggers if database exceeds 100MB and at least a quarter of it is free pages
  (`VACUUM` rewrites the whole file on the main thread, about a second per 200MB)
- Logs before/after size and bytes freed

## Usage Dashboard Components

Located in `src/renderer/components/UsageDashboard/`:

| Component                       | Purpose                                                    |
| ------------------------------- | ---------------------------------------------------------- |
| `UsageDashboardModal.tsx`       | Top-level modal with time range selector and tab layout    |
| `SummaryCards.tsx`              | Overview KPI cards (agents, queries, tokens, streak, ...)  |
| `ActivityHeatmap.tsx`           | Calendar heatmap of daily activity                         |
| `AgentUsageChart.tsx`           | Bar/line chart comparing queries per agent over time       |
| `AgentComparisonChart.tsx`      | Side-by-side agent comparison                              |
| `RadialActivityChart.tsx`       | Hour-of-day and day-of-week polar charts                   |
| `DurationTrendsChart.tsx`       | Duration trends over time                                  |
| `SourceDistributionChart.tsx`   | Interactive, Auto Run, Auto Drive, and Cue donut           |
| `LocationDistributionChart.tsx` | Local vs SSH remote distribution                           |
| `TasksByHourChart.tsx`          | Auto Run tasks by hour                                     |
| `AutoRunStats.tsx`              | Auto Run session statistics and details                    |
| `WizardStats.tsx`               | Auto Run wizard usage: time, runs, documents, tasks        |
| `LongestAutoRunsTable.tsx`      | Table of longest Auto Run sessions                         |
| `SessionStats.tsx`              | Agent Overview fleet statistics (Agent Statistics section) |
| `AgentCountTrendChart.tsx`      | Agents Over Time (reads `session_lifecycle`)               |
| `DashboardPanelState.tsx`       | Shared loading / error / empty wrapper for a panel         |
| `useDashboardResource.ts`       | Cached panel fetch, refetched per `stats:updated` table    |
| `ChartErrorBoundary.tsx`        | Error boundary for individual charts                       |
| `ChartSkeletons.tsx`            | Loading skeletons for chart placeholders                   |
| `EmptyState.tsx`                | Empty state when no data exists                            |
| `UsageDashboardFooter.tsx`      | Status bar: range label, per-tab summary, Esc hint         |
| `footerSummary.ts`              | All footer summary copy, as pure builders (see below)      |
| `useFooterSummary.ts`           | Store letting a panel publish its own footer line          |

### Range-Scoped vs Lifetime Token Totals

Two different numbers answer "how many tokens did this cost", and putting the
wrong one under the dashboard's range selector is a bug that looks like a frozen
counter:

| Source                             | Scope                        | Helper                                           |
| ---------------------------------- | ---------------------------- | ------------------------------------------------ |
| `Session.usageStats`               | Lifetime, per agent, in-hand | `aggregateUsage()` in `src/shared/usageStats.ts` |
| `StatsAggregation.bySessionTokens` | The selected time range      | `aggregateRangeUsage()` in the same module       |

`usageStats` is a counter that only ever grows, so it **cannot** move when the
range selector does. The Overview tab's Tokens and Cost cards were summing it,
and reported the same figure on Last 7 Days as on Last 365 Days while every other card
on the tab changed (issue #1399). Anything rendered under a range selector reads
`bySessionTokens` through `aggregateRangeUsage()`; the per-agent detail modal,
which has no range at all, legitimately keeps the lifetime figure.

One catch `aggregateRangeUsage` handles so callers do not have to: the stats DB
records provider-REPORTED cost per turn and nothing else, so an agent on a
provider that prices nothing itself stores zero. Pass the optional
`modelForSession` resolver and those sessions fall back to the same rate-table
estimate `resolveUsageCost` applies to a live agent, with `costEstimated` set so
the UI can mark the figure `~`.

### Footer Summaries (per-tab status line)

The footer's center slot states what the current tab is actually showing:
`24 of 84 agents`, `126 runs · 12 pipelines · 8 failed`, `3 accounts · peak
window 87%`. Every string is built by a pure function in `footerSummary.ts` -
do NOT inline a new one at a call site, or the separator, pluralization, and
tone drift across tabs within a release.

The rule is **whoever owns the data writes the summary**:

| Owner                                         | Tabs                                                                | How                                                        |
| --------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `UsageDashboardModal` (holds the aggregation) | `overview`, `agent-overview`, `activity`, `tokens`                  | `buildModalOwnedFooterSummary()` -> `fallbackSummary` prop |
| The panel (fetches or filters for itself)     | `agents`, `groups`, `autorun`, `cue`, `shortcuts`, `provider-usage` | `usePublishFooterSummary(tab, buildXSummary(...))`         |

A published summary always beats the modal's fallback, because the panel knows
about filter state and fetches the modal cannot see.

Two traps the implementation already handles - do not "simplify" them away:

- **Summaries are keyed by tab, not stored as one current value.** React mounts
  the incoming panel before unmounting the outgoing one, so a single-slot store
  would let the outgoing panel's cleanup erase the line the new tab just wrote.
- **It is a Zustand store, not a React context, on purpose.** A provider has to
  wrap the modal's whole body, and re-indenting that file is what turns a
  main -> rc merge into hand-resolution work (`rc` has split
  `UsageDashboardModal` into a directory).
- **`usePublishFooterSummary` must be called above any early return.** Panels
  with loading/error/empty branches (`CueStats`, `AutoRunStats`) bail early, and
  a hook cannot sit behind a return - the bailing panel is exactly the one that
  needs to clear its stale line. Pass `null` while loading.

`FooterSummaryTab` includes `'tokens'`, which this branch has no tab for; the
split dashboard on `rc` does, so the case is carried here to make that port a
copy rather than a rewrite.

## Module Organization

All stats code is in `src/main/stats/`:

| File                       | Purpose                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `index.ts`                 | Module barrel - re-exports all public APIs                                                    |
| `stats-db.ts`              | Core `StatsDB` class: lifecycle, integrity, VACUUM, backup/restore                            |
| `singleton.ts`             | Singleton instance management and performance metrics API                                     |
| `schema.ts`                | SQL table/index definitions and `runStatements()` utility                                     |
| `migrations.ts`            | Migration registry and execution engine                                                       |
| `types.ts`                 | Internal types (IntegrityCheckResult, BackupResult, Migration, etc.)                          |
| `query-events.ts`          | QueryEvent CRUD with statement caching                                                        |
| `auto-run.ts`              | AutoRunSession and AutoRunTask CRUD                                                           |
| `session-lifecycle.ts`     | SessionLifecycleEvent CRUD                                                                    |
| `aggregations.ts`          | Grouped aggregation passes, rollups, streak, and the per-range memo                           |
| `query-events-buffer.ts`   | Batched query-event writes and the post-commit flush listener                                 |
| `usage-export.ts`          | Dashboard export (JSON or CSV zip), shared by IPC and the CLI                                 |
| `usage-dashboard-reads.ts` | Reads shared by the IPC handlers and the CLI (delegation, Cue, quota)                         |
| `row-mappers.ts`           | SQLite row to TypeScript object mappers                                                       |
| `utils.ts`                 | Shared utilities (ID generation, time range, path normalization, StatementCache, PerfMetrics) |

## Key Source Files

| File                                      | Purpose                       |
| ----------------------------------------- | ----------------------------- |
| `src/main/stats/stats-db.ts`              | Core database class           |
| `src/main/stats/singleton.ts`             | Singleton + performance API   |
| `src/main/stats/schema.ts`                | SQL definitions               |
| `src/main/stats/migrations.ts`            | Schema evolution              |
| `src/main/stats/aggregations.ts`          | Dashboard aggregation queries |
| `src/main/stats/query-events.ts`          | Query event CRUD              |
| `src/main/stats/session-lifecycle.ts`     | Session lifecycle CRUD        |
| `src/main/stats/usage-export.ts`          | Dashboard export              |
| `src/shared/statsTimeRange.ts`            | Calendar-aligned range starts |
| `src/shared/daySeries.ts`                 | Gap-filling day series        |
| `src/main/ipc/handlers/stats.ts`          | IPC handler registration      |
| `src/shared/stats-types.ts`               | Shared type definitions       |
| `src/renderer/components/UsageDashboard/` | Dashboard UI components       |

## Commonly-reimplemented functions: stats and the Usage Dashboard

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Formatting, IDs, and pricing

- **Recording a refused turn, and what refusals add up to:** `modelDeclinedEvent()` in `src/shared/maestro-lib/stats/refusal-event-insert.ts`, `recordRefusal()` in `src/main/stats/record-refusal.ts`; `summarizeRefusals()`, `formatRefusalRate()` in `src/shared/refusalStats.ts`
- **Importing past refusals from transcripts:** `startRefusalImport()` in `src/main/stats/refusal-import.ts`, `createClaudeRefusalScan()` in `src/shared/claudeRefusalScan.ts`, `fileContainsAny()` in `src/main/utils/file-contains.ts`
- **The color of a refusal in a chart:** `refusalColor(theme)` in `src/renderer/components/UsageDashboard/refusalColors.ts`, `BAR_STRIPES` in `src/renderer/components/UsageDashboard/primitives/HorizontalBarList.tsx`
- **Where a dashboard time range starts:** `getTimeRangeStart()` in `src/shared/statsTimeRange.ts` (re-exported from `src/main/stats/utils.ts`)
- **Agent busy time and concurrency per ISO week:** `summarizeAgentActivityWeeks()` in `src/shared/agentActivityWeeks.ts`, fed by `getAgentActivityWeeks()` in `src/main/stats/usage-dashboard-reads.ts`
- **All-time peaks (busiest token hour, most delegated day):** `readTokenHourPeaks()` in `src/main/stats/token-hour-peaks.ts`, `delegationDayPeaks()` in `src/shared/delegation.ts`, joined by `leaderboardPeaks()` in `src/shared/leaderboardActivity.ts`
- **Splitting a Copilot usage record's input tokens:** `splitCopilotInput(usage)` in `src/shared/copilotTokenUsage.ts`, priced through `resolveAgentPricing()` in `src/shared/modelPricing.ts`
- **Live tokens-per-second rate:** `createThroughputTracker()`, `THROUGHPUT_WINDOWS_MS` in `src/shared/throughputRate.ts`
- **Tokens per second:** `extractClaudeSpeedSamples()`, `computeClaudeTokenSpeed()`, `CodexTokenSpeedTracker`, `StreamCallTimer`, `summarizeTokenSpeed()` in `src/shared/tokenSpeed.ts`; `formatTokensPerSecond()` in `src/shared/formatters.ts`
- **How fast the whole fleet produces output, as a named level:** `throughputLevelFor()`, `nextThroughputLevel()`, `measureThroughput()`, `mergeThroughputRecords()` in `src/shared/throughputLevels.ts`; `rememberThroughputRecord()` in `src/main/stats/token-speed.ts`; `<ThroughputLevelCard>`
- **Counting a delegation action:** `recordActivityCounter()` in `src/main/stats/record-activity.ts`, over `ACTIVITY_COUNTERS` in `src/shared/activityCounters.ts`
- **Recording a finished turn as a query (one row of `query_events`):** `recordQueryEvent()` in `src/main/stats/record-query.ts`
- **Token usage of projects on another computer:** `projectTokenUsage()`, `collectProjectBreakdowns()` in `src/main/stats/token-usage/project-breakdowns.ts`; `collectRemoteBreakdowns()` in `src/main/stats/token-usage/remote-breakdowns.ts`; wire in `src/shared/projectTokenUsage.ts`
- **Lifetime tokens and cost of the conversations Maestro ran (leaderboard):** `readTranscriptTokenTotals()` in `src/main/stats/transcript-token-totals.ts`, over `getConversationTokens(sessionIds)` in `src/main/stats/lifetime-usage/lifetime-usage-service.ts`
- **Lifetime usage totals (About's Global Statistics, `stats-lifetime`):** `getLifetimeUsage()` in `src/main/stats/lifetime-usage/lifetime-usage-service.ts`, `summarizeLifetimeUsage()` in `src/main/stats/lifetime-usage/lifetime-summary.ts`, `loadFirstUsedMs()` in `src/main/stats/lifetime-usage/first-used.ts`
- **Leaderboard standing (About's standing strip, `leaderboard-standing`):** `readLeaderboardStanding()` in `src/main/leaderboard/standing.ts`; `locateLeaderboardStanding()`, `leaderboardStandingWindow()` in `src/shared/leaderboardStanding.ts`
- **Claude usage older than its transcripts (Claude Code's own counters):** `claudeCounterFileDays()`, `mergeClaudeCounterDays()`, `estimateFromClaudeCounters()` in `src/main/stats/lifetime-usage/claude-usage-counters.ts`
- **Input tokens for a total of input and output:** `reportedInputTokens(usage)`, `storedReportedInputTokens(agentType, tokens)` in `src/shared/modelUsage.ts`; `sumInputCacheWrites()` in `src/shared/usageStats.ts` (never a bare `inputTokens + outputTokens`)

#### Main process: stores, persistence, platform

- **A cache derivation upgrade that survives being killed:** `isDerivationStale()`, `beginDerivationUpgrade()`, `recordUpgradeBaseline()`, `shouldFinalizeDerivationUpgrade()`, `finishDerivationUpgrade()` in `src/main/utils/statsCache.ts`.
- **Showing the progress of a long scan:** `withStatsIndexing()` in `src/main/stats/stats-indexing.ts`, `summarizeStatsIndexing()` in `src/shared/statsIndexing.ts`, drawn by `<StatsIndexingHost>`
- **Writing lifetime counters that must never go down:** `mergeUsagePeaks()`, `mergeLifetimeCounter()` in `src/shared/usagePeaks.ts`, `mergeAutoRunStats()` in `src/shared/autoRunStatsMerge.ts`, `mergeKeyboardMasteryStats()` in `src/shared/keyboardMasteryMerge.ts`, enforced by `settings:set`

#### Providers, accounts, and auth

- **Keeping a plan account on the Usage Dashboard after its agents leave:** `rememberQuotaAccounts()`, `pruneMissingQuotaAccounts()` in `src/main/stores/quotaAccountsStore.ts`; `partitionSnapshotsByAge()`, `SNAPSHOT_RETENTION_MS` in `src/main/stores/usageSnapshotRetention.ts`
- **Codex rate-limit reset credits:** spend rules (`describeCreditSpend()`) in `src/shared/codexResetCredits.ts`, primitives in `src/main/agents/codex-reset-credits.ts`, state in `src/renderer/stores/codexResetCreditsStore.ts`, automation in `src/renderer/services/codexAutoReset.ts`
- **Claude usage-limit reset grants:** spend rules (`describeClaudeGrantSpend()`, `nextClaudeGrantToSpend()`) in `src/shared/claudeResetGrants.ts`, primitives in `src/main/agents/claude-reset-grants.ts`, state in `src/renderer/stores/claudeResetGrantsStore.ts`
- **Which plan quota an agent draws on (one-login providers included):** `resolveQuotaAccountKey()`, `soleAccountKey()` in `src/shared/providerProfiles.ts`; Antigravity's reading in `src/main/agents/antigravity-usage-sampler.ts`, `parseAntigravityUsage()` in `src/shared/antigravityUsage.ts`
- **Re-sampling usage after a limit reset:** `createPostResetResampler()`, `peakOfPercents()` in `src/renderer/stores/postResetResample.ts`; `<ResetCreditsSection>` in `src/renderer/components/UsageDashboard/quota/ResetCreditsSection.tsx`
- **A Claude account's plan usage without the TUI:** `fetchClaudeOAuthUsage()` in `src/main/agents/claude-oauth-usage.ts`, over `readClaudeOAuthCredentials()`, `claudeOAuthHeaders()` in `src/main/agents/claude-oauth.ts`

#### UI components and widgets

- **"Show N more" under a dashboard list:** `<ShowMoreButton>` in `src/renderer/components/UsageDashboard/ShowMoreButton.tsx`
- **A Usage Dashboard panel that fails on its own:** `<PanelErrorNote>` in `src/renderer/components/UsageDashboard/PanelErrorNote.tsx`
- **What the Models tab derives from a `ModelUsage` record:** `summarizeModelUsage()`, `sortModelSources()`, `sortModelTasks()`, `latencyBarRows()`, `routedTierSlices()` in `src/renderer/components/UsageDashboard/ModelUsage/modelUsageView.ts`; `<LatencyBars>`
- **Usage Dashboard card tile:** `<EntityTile>` in `src/renderer/components/UsageDashboard/EntityTile.tsx`
- **Usage Dashboard metric tile:** `<MetricCard>` in `src/renderer/components/UsageDashboard/SummaryCards.tsx`
- **Color for the Nth chart series:** `getSeriesColor(index, theme, colorBlindMode?)` in `src/renderer/components/UsageDashboard/chartUtils.ts`
- **Loading / error / empty states for a dashboard panel:** `useDashboardResource()`, `<DashboardPanelState>` in `src/renderer/components/UsageDashboard/`
- **The bars of a `<DayBarTimeline>`:** `buildDayBars()` in `src/renderer/components/UsageDashboard/dayBars.ts`
- **Per-day chart series with idle days kept:** `fillDaySeries()`, `localDaysBetween()` in `src/shared/daySeries.ts`; `usageReadWindow()` in `src/shared/statsTimeRange.ts`
- **Usage Dashboard reads for the CLI and export:** `src/main/stats/usage-dashboard-reads.ts` over `src/shared/usageDashboardReads.ts`
- **The providers with a readable plan quota (Providers tab groups):** `QUOTA_SOURCES`, `useAvailableQuotaSources()`, `quotaSourceLabel()` in `src/renderer/components/UsageDashboard/quota/quotaSources.ts`
- **Which tabs the Usage Dashboard offers right now:** `isUsageDashboardTabAvailable()`, `buildUsageDashboardTabs()`, `loadUsageDashboardTabData()` in `src/renderer/components/UsageDashboard/availableTabs.ts`
