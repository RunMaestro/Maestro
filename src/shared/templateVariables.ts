import { buildSessionDeepLink, buildGroupDeepLink } from './deep-link-urls';
import { formatAdditionalDirectoriesForPrompt } from './additionalDirectories';
import type { ConsultBudgetStatus } from './consultBudget';
import { formatPeerAgentsForPrompt, type ResolvedPeer } from './peerAgents';
import type { AdditionalDirectory } from './types';
import { resolveEncoreFeatures, type EncoreFeatureDefaults } from './encoreFeatureDefaults';
import type { SystemOnePromptVariables } from './local-models/system-one-prompt';

/**
 * Template Variable System for Auto Run and Custom AI Commands
 *
 * Available variables (case-insensitive):
 *
 * Conductor Variables (the Maestro user):
 *   {{CONDUCTOR_PROFILE}} - User's About Me profile (from Settings → General)
 *
 * Agent Variables:
 *   {{AGENT_ID}}          - Agent UUID (Maestro agent identifier, for CLI commands)
 *   {{AGENT_NAME}}        - Agent name
 *   {{AGENT_PATH}}        - Agent home directory path (full path to project)
 *   {{AGENT_GROUP}}       - Agent's group name (if grouped)
 *   {{AGENT_SESSION_ID}}  - Agent session ID (for conversation continuity)
 *   {{AGENT_HISTORY_PATH}} - Path to agent's history JSON file (for task recall)
 *   {{AGENT_JOURNEY_PATH}} - Path to agent's User Journey JSONL file (what the user did in Maestro)
 *   {{TAB_ID}}            - This conversation's AI tab ID (for CLI targeting; empty on headless spawns)
 *   {{TAB_NAME}}          - Custom tab name (alias: SESSION_NAME)
 *   {{TOOL_TYPE}}         - Agent type (claude-code, codex, opencode, kilo, factory-droid)
 *
 * Path Variables:
 *   {{CWD}}               - Current working directory
 *   {{AUTORUN_FOLDER}}    - Auto Run documents folder path
 *   {{ADDITIONAL_DIRECTORIES}} - Markdown block of extra granted directories (empty when none)
 *   {{PEER_AGENTS}}       - Markdown block of authorized peer agents and how to reach them (empty when none)
 *   {{WORKTREE_BASE_PATH}} - Directory where this agent's git worktrees are created (empty when none is configured)
 *   {{COMPUTER_HISTORY_DIR}} - Computer History store on this machine (empty for SSH-remote agents)
 *   {{MAESTRO_RUN_PATH}}  - The MaestroRun launcher on this Mac (empty until it is installed and granted)
 *
 * Auto Run Variables:
 *   {{DOCUMENT_NAME}}     - Current Auto Run document name (without .md)
 *   {{DOCUMENT_PATH}}     - Full path to current Auto Run document
 *   {{LOOP_NUMBER}}       - Current loop iteration (5-digit padded, e.g., 00001)
 *   {{GOAL}}              - Goal-Driven Auto Run: the free-text objective the agent pursues
 *   {{GOAL_EXIT_CRITERIA}} - Goal-Driven Auto Run: free-text description of what "done" looks like
 *   {{GOAL_PERSISTENCE}}  - Goal-Driven Auto Run: the persistence window brief (empty when persistence is off)
 *   {{GOAL_VERIFICATION}} - Goal-Driven Auto Run: the verify command and the last rejected check
 *
 * Date/Time Variables:
 *   {{DATE}}              - Current date (YYYY-MM-DD)
 *   {{TIME}}              - Current time (HH:MM:SS)
 *   {{DATETIME}}          - Full datetime (YYYY-MM-DD HH:MM:SS)
 *   {{TIMESTAMP}}         - Unix timestamp in milliseconds
 *   {{DATE_SHORT}}        - Short date (MM/DD/YY)
 *   {{TIME_SHORT}}        - Short time (HH:MM)
 *   {{YEAR}}              - Current year (YYYY)
 *   {{MONTH}}             - Current month (01-12)
 *   {{DAY}}               - Current day (01-31)
 *   {{WEEKDAY}}           - Day of week (Monday, Tuesday, etc.)
 *
 * Git Variables (if available):
 *   {{GIT_BRANCH}}        - Current git branch name (requires git repo)
 *   {{IS_GIT_REPO}}       - "true" or "false"
 *
 * Deep Link Variables:
 *   {{AGENT_DEEP_LINK}}   - maestro:// deep link to this agent
 *   {{TAB_DEEP_LINK}}     - maestro:// deep link to this agent + active tab
 *   {{GROUP_DEEP_LINK}}   - maestro:// deep link to this agent's group (if grouped)
 *
 * Context Variables:
 *   {{CONTEXT_USAGE}}     - Current context window usage percentage
 *
 * Maestro Variables:
 *   {{MAESTRO_CLI_PATH}}  - Platform-appropriate path to maestro-cli
 *
 * System One Variables (filled only in a system prompt, and only while a System One
 * request from the agent would be answered; empty otherwise):
 *   {{SYSTEM_ONE_ENGINE}}     - The engine that answers, as a person reads it
 *   {{SYSTEM_ONE_CALIBRATED}} - Whether its numbers are calibrated, and what to do about it
 *   {{SYSTEM_ONE_BUDGET}}     - The daily budget and roughly how much of it is left
 *
 * Cue Variables (Cue automation only):
 *   {{CUE_EVENT_TYPE}}      - Cue event type (app.startup, time.heartbeat, time.scheduled, file.changed, agent.completed, autorun.completed, github.*, task.pending, cli.trigger, presence.*, power.*, system.wake, agent.idle, webhook.received)
 *   {{CUE_EVENT_TIMESTAMP}} - Cue event timestamp
 *   {{CUE_TRIGGER_NAME}}   - Cue trigger/subscription name
 *   {{CUE_RUN_ID}}         - Cue run UUID
 *   {{CUE_FILE_PATH}}      - Changed file path (file.changed events)
 *   {{CUE_FILE_NAME}}      - Changed file name
 *   {{CUE_FILE_DIR}}       - Changed file directory
 *   {{CUE_FILE_EXT}}       - Changed file extension
 *   {{CUE_FILE_CHANGE_TYPE}} - Change type: add, change, or unlink (file.changed events)
 *   {{CUE_SOURCE_SESSION}} - Source agent name (agent.completed and autorun.completed events)
 *   {{CUE_SOURCE_OUTPUT}}  - Source session output (agent.completed events)
 *   {{CUE_SOURCE_STATUS}}  - Source run status: completed, failed, timeout (agent.completed events)
 *   {{CUE_SOURCE_EXIT_CODE}} - Source process exit code (agent.completed events)
 *   {{CUE_SOURCE_DURATION}} - Source run duration in ms (agent.completed and autorun.completed events)
 *   {{CUE_SOURCE_TRIGGERED_BY}} - Subscription that triggered the source (agent.completed events)
 *
 *   {{CUE_AUTORUN_STATUS}}          - How the Auto Run ended: completed, stopped, or failed (autorun.completed events)
 *   {{CUE_AUTORUN_DOCS}}            - Comma-separated documents the Auto Run was given (autorun.completed events)
 *   {{CUE_AUTORUN_COMPLETED_TASKS}} - Tasks the Auto Run completed, or a goal run's progress from 0 to 100 (autorun.completed events)
 *   {{CUE_AUTORUN_TOTAL_TASKS}}     - Tasks in the Auto Run's documents, already-checked ones included; 100 for a goal run (autorun.completed events)
 *
 *   {{CUE_TASK_FILE}}        - File path with pending tasks (task.pending events)
 *   {{CUE_TASK_FILE_NAME}}   - File name with pending tasks (task.pending events)
 *   {{CUE_TASK_FILE_DIR}}    - Directory of file with pending tasks (task.pending events)
 *   {{CUE_TASK_COUNT}}       - Number of pending tasks found (task.pending events)
 *   {{CUE_TASK_LIST}}        - Formatted list of pending tasks (task.pending events)
 *   {{CUE_TASK_CONTENT}}     - Full file content, truncated to 10K chars (task.pending events)
 *
 *   {{CUE_GH_TYPE}}         - GitHub item type: "pull_request" or "issue" (github.* events)
 *   {{CUE_GH_NUMBER}}       - PR/issue number (github.* events)
 *   {{CUE_GH_TITLE}}        - PR/issue title (github.* events)
 *   {{CUE_GH_AUTHOR}}       - PR/issue author login (github.* events)
 *   {{CUE_GH_URL}}          - PR/issue HTML URL (github.* events)
 *   {{CUE_GH_BODY}}         - PR/issue body text, truncated (github.* events)
 *   {{CUE_GH_LABELS}}       - Comma-separated labels (github.* events)
 *   {{CUE_GH_STATE}}        - State: "open" or "closed" (github.* events)
 *   {{CUE_GH_REPO}}         - GitHub repo (owner/repo) (github.* events)
 *   {{CUE_GH_BRANCH}}       - Head branch (github.pull_request events)
 *   {{CUE_GH_BASE_BRANCH}}  - Base branch (github.pull_request events)
 *   {{CUE_GH_ASSIGNEES}}    - Comma-separated assignees (github.issue events)
 *
 *   {{CUE_CLI_PROMPT}}      - Prompt text passed via --prompt flag (cli.trigger events)
 *   {{CUE_SOURCE_AGENT_ID}} - Source agent ID: passed via --source-agent-id (cli.trigger events), or the agent whose Auto Run ended (autorun.completed events)
 *   {{CUE_FROM_AGENT}}      - Triggering upstream agent ID or session ID - populated from sourceSessionId (agent.completed, autorun.completed) or sourceAgentId (cli.trigger)
 *
 *   {{CUE_FIRE_AT}}         - Originally-scheduled fire timestamp (ISO-8601 with timezone) for time.once events
 *
 *   {{CUE_PRESENCE_REASON}} - What marked the transition: unlock, input, session-active (return) or lock, idle, suspend, session-inactive (leave) - presence.* events
 *   {{CUE_AWAY_SINCE}}      - ISO timestamp of the user's last input before the absence (presence.* events)
 *   {{CUE_AWAY_MINUTES}}    - How long the user was away, in whole minutes (presence.* events)
 *
 *   {{CUE_POWER_SOURCE}}     - The power source this computer switched to: battery or ac (power.* events)
 *   {{CUE_POWER_CHANGED_AT}} - ISO timestamp of the switch; for one made during sleep, when the computer woke (power.* events)
 *
 *   {{CUE_SLEPT_AT}}        - ISO timestamp of when the computer went to sleep (system.wake events)
 *   {{CUE_SLEEP_MINUTES}}   - How long the computer slept, in whole minutes (system.wake events)
 *   {{CUE_IDLE_SINCE}}      - ISO timestamp of when the agent's last work ended (agent.idle events)
 *   {{CUE_IDLE_MINUTES}}    - How long the agent has been idle, in whole minutes (agent.idle events)
 *
 *   {{CUE_WEBHOOK_BODY}}        - Webhook payload, pretty-printed JSON (webhook.received events)
 *   {{CUE_WEBHOOK_EVENT}}       - Vendor event name, e.g. "pull_request" (webhook.received events)
 *   {{CUE_WEBHOOK_PATH}}        - Path segment the delivery arrived on (webhook.received events)
 *   {{CUE_WEBHOOK_DELIVERY_ID}} - Vendor delivery id (webhook.received events)
 *   {{CUE_WEBHOOK_HEADERS}}     - Request headers as key: value lines, secrets redacted (webhook.received events)
 */

/**
 * Detect the current platform in both Node.js (main process / CLI) and
 * renderer (browser) contexts.  The renderer has no `process` global -
 * platform is exposed via the preload bridge at `window.maestro.platform`.
 */
function getCurrentPlatform(): string {
	// Renderer FIRST: the real OS platform arrives via the preload bridge. This
	// must win over `process.platform`, because the renderer's `process` polyfill
	// (process-shim.js) reports platform `'browser'`, which would otherwise mask
	// the real OS and send agents a wrong (Linux) maestro-cli path on Windows/mac.
	if (typeof globalThis !== 'undefined' && (globalThis as any).maestro?.platform) {
		return (globalThis as any).maestro.platform;
	}

	// Node (main process / CLI): the genuine process.platform. Guard against the
	// shim's 'browser' value in case this ever runs in a polyfilled context.
	if (
		typeof process !== 'undefined' &&
		process.platform &&
		(process.platform as string) !== 'browser'
	) {
		return process.platform;
	}
	return 'linux'; // safe fallback
}

/**
 * Returns the platform-appropriate command to run maestro-cli.
 * The CLI is bundled as a JS file inside the Maestro application package,
 * so the returned value includes the `node` invocation with the full path.
 */
export function getMaestroCLIPath(): string {
	// Prefer the real, on-disk path the main process resolved and handed to the
	// renderer via preload (`window.maestro.maestroCliPath`). This is correct in
	// both dev (`dist/cli/maestro-cli.js`) and packaged builds, so it beats the
	// platform-default guesses below. Absent in pure Node contexts (CLI), which
	// fall through to the platform default.
	const resolved =
		typeof globalThis !== 'undefined' ? (globalThis as any).maestro?.maestroCliPath : undefined;
	if (typeof resolved === 'string' && resolved) {
		return `node "${resolved}"`;
	}

	const platform = getCurrentPlatform();
	switch (platform) {
		case 'darwin':
			return 'node "/Applications/Maestro.app/Contents/Resources/maestro-cli.js"';
		case 'win32': {
			const programFiles =
				(typeof process !== 'undefined' && process.env?.ProgramFiles) || 'C:\\Program Files';
			return `node "${programFiles}\\Maestro\\resources\\maestro-cli.js"`;
		}
		default:
			// Linux (deb/rpm installs to /opt)
			return 'node "/opt/Maestro/resources/maestro-cli.js"';
	}
}

/**
 * Minimal session interface that works for both CLI (SessionInfo) and renderer (Session)
 */
export interface TemplateSessionInfo {
	id: string;
	name: string;
	toolType: string;
	cwd: string;
	projectRoot?: string;
	fullPath?: string;
	autoRunFolderPath?: string;
	agentSessionId?: string;
	isGitRepo?: boolean;
	contextUsage?: number;
	/** Extra directories granted beyond the working directory (prompt-level grants). */
	additionalDirectories?: AdditionalDirectory[];
	/**
	 * Per-agent worktree settings. Only `basePath` is read here: it becomes
	 * {{WORKTREE_BASE_PATH}}, the one place an agent may create a worktree.
	 */
	worktreeConfig?: { basePath?: string };
}

export interface TemplateContext {
	session: TemplateSessionInfo;
	gitBranch?: string;
	groupName?: string;
	groupId?: string;
	activeTabId?: string;
	autoRunFolder?: string;
	loopNumber?: number;
	// Auto Run document context
	documentName?: string;
	documentPath?: string;
	// Goal-Driven Auto Run context (only set for goal-driven runs)
	goal?: string;
	goalExitCriteria?: string;
	/**
	 * Pre-formatted handoff block from the previous goal iteration (see
	 * src/shared/goalDriven/goalHandoff.ts). Empty on the first iteration.
	 */
	predecessorHandoff?: string;
	/**
	 * Pre-formatted persistence window brief (see
	 * src/shared/goalDriven/goalPersistence.ts). Empty when persistence is off.
	 */
	goalPersistence?: string;
	/**
	 * Pre-formatted verify-command block (see
	 * src/shared/goalDriven/goalVerification.ts). Empty when the run has no
	 * verify command.
	 */
	goalVerification?: string;
	// History file path for task recall
	historyFilePath?: string;
	/**
	 * The agent's User Journey file, for {{AGENT_JOURNEY_PATH}}. Builders leave
	 * it unset for SSH-remote agents, whose shell cannot reach that path.
	 */
	journeyFilePath?: string;
	/**
	 * `<userData>/computer-history` on the Maestro machine, for the Computer
	 * History system-prompt section. Builders leave it unset for SSH-remote
	 * agents, whose shell cannot reach that path.
	 */
	computerHistoryDir?: string;
	/**
	 * Absolute path of the `maestro-run` launcher, set only while MaestroRun is
	 * installed, verified, and holds Full Disk Access. The MaestroRun
	 * system-prompt section is included under exactly the same condition.
	 */
	maestroRunPath?: string;
	/**
	 * Absolute path of `maestro-cli.js` as the main process resolved it. The
	 * renderer gets it through preload (`window.maestro.maestroCliPath`); a
	 * main-process builder has no such global and passes it here. Unset falls
	 * back to `getMaestroCLIPath()`.
	 */
	maestroCliPath?: string;
	/**
	 * The agent's peer roster (`resolvePeerRoster` in `src/shared/peerAgents.ts`),
	 * rendered as {{PEER_AGENTS}}. It is resolved by the two system prompt
	 * builders and by nothing else, because a group grant needs the whole fleet
	 * and the session object does not carry it. An absent value renders nothing,
	 * which is what every other call site gets.
	 */
	peerRoster?: ResolvedPeer[];
	/**
	 * Where the consultation budget stands for the turn being spawned
	 * (`ConsultBudgetStatus` in `src/shared/consultBudget.ts`), rendered as one
	 * sentence of {{PEER_AGENTS}}. A builder sets it only when it knows which
	 * chain the turn is in; unset leaves the sentence out.
	 */
	consultBudget?: ConsultBudgetStatus;
	/**
	 * The name of the group the agent being spawned leads (`groupLedBy()` in
	 * `src/shared/groupLead.ts`), said in {{PEER_AGENTS}}. Unset for every agent
	 * that is not a Group Lead.
	 */
	peerLeadsGroup?: string;
	/**
	 * What the System One system-prompt section says about the engine and the
	 * budget (`systemOnePromptVariables`). A builder sets it only while a System
	 * One request from this agent would be answered, which is exactly when the
	 * section is included; unset renders the three variables empty.
	 */
	systemOne?: SystemOnePromptVariables;
	// Conductor profile (user's About Me from settings)
	conductorProfile?: string;
	/** The clock for the date and time variables. Absent: the real time. */
	now?: Date;
	// Cue event context (for Cue automation prompts)
	cue?: {
		pluginId?: string;
		pluginTopic?: string;
		pluginEventId?: string;
		pluginMetadata?: string;
		eventType?: string;
		eventTimestamp?: string;
		triggerName?: string;
		runId?: string;
		filePath?: string;
		fileName?: string;
		fileDir?: string;
		fileExt?: string;
		fileChangeType?: string;
		sourceSession?: string;
		sourceOutput?: string;
		sourceStatus?: string;
		sourceExitCode?: string;
		sourceDuration?: string;
		sourceTriggeredBy?: string;
		// Auto Run end fields (autorun.completed)
		/** How the run ended: completed, stopped, or failed. */
		autoRunStatus?: string;
		/** Comma-separated folder-relative document names. Empty for a goal run. */
		autoRunDocs?: string;
		autoRunCompletedTasks?: string;
		autoRunTotalTasks?: string;
		// Task pending fields (task.pending)
		taskFile?: string;
		taskFileName?: string;
		taskFileDir?: string;
		taskCount?: string;
		taskList?: string;
		taskContent?: string;
		// GitHub event fields (github.pull_request, github.issue)
		ghType?: string;
		ghNumber?: string;
		ghTitle?: string;
		ghAuthor?: string;
		ghUrl?: string;
		ghBody?: string;
		ghLabels?: string;
		ghState?: string;
		ghRepo?: string;
		ghBranch?: string;
		ghBaseBranch?: string;
		ghAssignees?: string;
		ghMergedAt?: string;
		/** The label that was just added (github.label only). */
		ghLabel?: string;
		/** Who added the label (github.label only). */
		ghLabelActor?: string;
		/** ISO timestamp of the label add (github.label only). */
		ghLabeledAt?: string;
		/**
		 * Comments posted to this PR/issue since the previous Cue fire,
		 * formatted as a single human-readable block. Empty on the initial
		 * discovery fire; only populated for re-trigger fires when
		 * `retrigger_on_comments` is enabled. Surfaced as {{CUE_NEW_COMMENTS}}.
		 */
		ghNewComments?: string;
		/** "true" when this fire is a re-trigger (vs. initial discovery). */
		ghIsRetrigger?: string;
		/** Re-trigger fire count for this PR/issue (1-based; 0 on initial). */
		ghRetriggerCount?: string;
		// Presence fields (presence.return, presence.leave)
		presenceReason?: string;
		awaySince?: string;
		awayMinutes?: string;
		// Power fields (power.battery, power.ac)
		powerSource?: string;
		powerChangedAt?: string;
		// Wake fields (system.wake)
		sleptAt?: string;
		sleepMinutes?: string;
		// Idle fields (agent.idle)
		idleSince?: string;
		idleMinutes?: string;
		// CLI trigger fields (cli.trigger)
		cliPrompt?: string;
		sourceAgentId?: string;
		// Unified upstream-agent session ID - `sourceSessionId` for agent.completed,
		// `sourceAgentId` for cli.trigger; autorun.completed sets both to the agent
		// whose Auto Run ended. Surfaced as {{CUE_FROM_AGENT}}.
		fromAgent?: string;
		// time.once fields - originally-scheduled fire timestamp (ISO-8601 with TZ).
		fireAt?: string;
		// webhook.received fields
		/** Path segment the delivery arrived on (the part after `/cue/`). */
		webhookPath?: string;
		/** Vendor event name from `X-GitHub-Event` / `X-GitLab-Event` / etc. */
		webhookEvent?: string;
		/** Vendor delivery id, or a locally generated UUID when absent. */
		webhookDeliveryId?: string;
		/** Pretty-printed JSON payload (raw text for non-JSON bodies), truncated. */
		webhookBody?: string;
		/** Request headers as `key: value` lines, with auth material redacted. */
		webhookHeaders?: string;
	};
}

// List of all available template variables for documentation (alphabetically sorted)
// Variables marked as autoRunOnly are only shown in Auto Run contexts, not in AI Commands settings
// Variables marked as cueOnly are only shown in Cue automation contexts
// Variables marked with an encoreFlag (and every cueOnly one, which belongs to
// Maestro Cue) are listed only while that Encore Feature is on: read the list
// through availableTemplateVariables()
export const TEMPLATE_VARIABLES = [
	{
		variable: '{{ADDITIONAL_DIRECTORIES}}',
		description: 'Extra granted directories with read/write access (empty when none)',
	},
	{ variable: '{{AGENT_DEEP_LINK}}', description: 'Deep link to this agent (maestro://)' },
	{ variable: '{{AGENT_GROUP}}', description: 'Agent group name' },
	{ variable: '{{AGENT_ID}}', description: 'Agent UUID (for CLI targeting)' },
	{ variable: '{{CONDUCTOR_PROFILE}}', description: "Conductor's About Me profile" },
	{
		variable: '{{COMPUTER_HISTORY_DIR}}',
		description: 'Computer History store path (empty for SSH agents)',
		encoreFlag: 'computerHistory',
	},
	{
		variable: '{{MAESTRO_RUN_PATH}}',
		description: 'MaestroRun launcher path (empty until installed and granted)',
		encoreFlag: 'maestroRun',
	},
	{ variable: '{{AGENT_HISTORY_PATH}}', description: 'History file path (task recall)' },
	{ variable: '{{AGENT_JOURNEY_PATH}}', description: 'User Journey file path (user actions)' },
	{ variable: '{{AGENT_NAME}}', description: 'Agent name' },
	{ variable: '{{AGENT_PATH}}', description: 'Agent home directory path' },
	{ variable: '{{AGENT_SESSION_ID}}', description: 'Agent session ID' },
	{ variable: '{{AUTORUN_FOLDER}}', description: 'Auto Run folder path', autoRunOnly: true },
	{
		variable: '{{WORKTREE_BASE_PATH}}',
		description: 'Directory where git worktrees are created (empty when not configured)',
	},
	{ variable: '{{TAB_ID}}', description: "This conversation's tab ID (for CLI targeting)" },
	{ variable: '{{TAB_NAME}}', description: 'Custom tab name' },
	{ variable: '{{CONTEXT_USAGE}}', description: 'Context usage %' },
	{
		variable: '{{CUE_AUTORUN_COMPLETED_TASKS}}',
		description:
			"Tasks the Auto Run completed, or a goal run's progress from 0 to 100 (autorun.completed events)",
		cueOnly: true,
	},
	{
		variable: '{{CUE_AUTORUN_DOCS}}',
		description: 'Documents the Auto Run was given, comma-separated (autorun.completed events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_AUTORUN_STATUS}}',
		description: 'How the Auto Run ended: completed, stopped, or failed (autorun.completed events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_AUTORUN_TOTAL_TASKS}}',
		description:
			"Tasks in the Auto Run's documents, already-checked ones included; 100 for a goal run (autorun.completed events)",
		cueOnly: true,
	},
	{
		variable: '{{CUE_CLI_PROMPT}}',
		description: 'CLI prompt override (cli.trigger events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_SOURCE_AGENT_ID}}',
		description:
			'Source agent ID: --source-agent-id (cli.trigger) or the agent whose Auto Run ended (autorun.completed)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_FROM_AGENT}}',
		description:
			'Upstream agent/session ID - populated from sourceSessionId (agent.completed, autorun.completed) or sourceAgentId (cli.trigger)',
		cueOnly: true,
	},
	{ variable: '{{CUE_EVENT_TIMESTAMP}}', description: 'Cue event timestamp', cueOnly: true },
	{ variable: '{{CUE_PLUGIN_ID}}', description: 'Authenticated plugin ID', cueOnly: true },
	{
		variable: '{{CUE_PLUGIN_TOPIC}}',
		description: 'Authenticated plugin event topic',
		cueOnly: true,
	},
	{ variable: '{{CUE_PLUGIN_EVENT_ID}}', description: 'Stable plugin event ID', cueOnly: true },
	{ variable: '{{CUE_PLUGIN_METADATA}}', description: 'Opaque plugin event JSON', cueOnly: true },
	{ variable: '{{CUE_EVENT_TYPE}}', description: 'Cue event type', cueOnly: true },
	{
		variable: '{{CUE_GH_ASSIGNEES}}',
		description: 'Issue assignees (comma-separated)',
		cueOnly: true,
	},
	{ variable: '{{CUE_GH_AUTHOR}}', description: 'PR/issue author login', cueOnly: true },
	{ variable: '{{CUE_GH_BASE_BRANCH}}', description: 'PR base branch', cueOnly: true },
	{ variable: '{{CUE_GH_BODY}}', description: 'PR/issue body (truncated)', cueOnly: true },
	{ variable: '{{CUE_GH_BRANCH}}', description: 'PR head branch', cueOnly: true },
	{
		variable: '{{CUE_GH_IS_RETRIGGER}}',
		description: '"true" if this fire is a re-trigger (vs. initial discovery)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_GH_LABEL}}',
		description: 'The label that was just added (github.label)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_GH_LABEL_ACTOR}}',
		description: 'Who added the label (github.label)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_GH_LABELED_AT}}',
		description: 'When the label was added (github.label)',
		cueOnly: true,
	},
	{ variable: '{{CUE_GH_LABELS}}', description: 'Labels (comma-separated)', cueOnly: true },
	{ variable: '{{CUE_GH_MERGED_AT}}', description: 'PR merge timestamp', cueOnly: true },
	{
		variable: '{{CUE_GH_RETRIGGER_COUNT}}',
		description: 'Re-trigger fire count for this PR/issue (1-based; 0 on initial)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_NEW_COMMENTS}}',
		description:
			'Comments posted since the previous fire (github.* events with retrigger_on_comments)',
		cueOnly: true,
	},
	{ variable: '{{CUE_GH_NUMBER}}', description: 'PR/issue number', cueOnly: true },
	{ variable: '{{CUE_GH_REPO}}', description: 'GitHub repo (owner/repo)', cueOnly: true },
	{ variable: '{{CUE_GH_STATE}}', description: 'PR/issue state', cueOnly: true },
	{ variable: '{{CUE_GH_TITLE}}', description: 'PR/issue title', cueOnly: true },
	{ variable: '{{CUE_GH_TYPE}}', description: 'Item type (pull_request/issue)', cueOnly: true },
	{ variable: '{{CUE_GH_URL}}', description: 'PR/issue HTML URL', cueOnly: true },
	{ variable: '{{CUE_TASK_CONTENT}}', description: 'Task file content (truncated)', cueOnly: true },
	{ variable: '{{CUE_TASK_COUNT}}', description: 'Number of pending tasks', cueOnly: true },
	{ variable: '{{CUE_TASK_FILE}}', description: 'File path with pending tasks', cueOnly: true },
	{
		variable: '{{CUE_TASK_FILE_DIR}}',
		description: 'Directory of task file',
		cueOnly: true,
	},
	{
		variable: '{{CUE_TASK_FILE_NAME}}',
		description: 'Name of file with pending tasks',
		cueOnly: true,
	},
	{ variable: '{{CUE_TASK_LIST}}', description: 'Formatted list of pending tasks', cueOnly: true },
	{
		variable: '{{CUE_FILE_CHANGE_TYPE}}',
		description: 'Change type (add/change/unlink)',
		cueOnly: true,
	},
	{ variable: '{{CUE_FILE_DIR}}', description: 'Changed file directory', cueOnly: true },
	{ variable: '{{CUE_FILE_EXT}}', description: 'Changed file extension', cueOnly: true },
	{ variable: '{{CUE_FILE_NAME}}', description: 'Changed file name', cueOnly: true },
	{ variable: '{{CUE_FILE_PATH}}', description: 'Changed file path', cueOnly: true },
	{
		variable: '{{CUE_FIRE_AT}}',
		description: 'Originally-scheduled fire timestamp (time.once events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_PRESENCE_REASON}}',
		description: 'What marked the return or leave: unlock, input, lock, idle, suspend (presence.*)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_AWAY_SINCE}}',
		description: "When the user's absence began (presence.*)",
		cueOnly: true,
	},
	{
		variable: '{{CUE_AWAY_MINUTES}}',
		description: 'How long the user was away, in minutes (presence.*)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_POWER_SOURCE}}',
		description: 'Power source this computer switched to: battery or ac (power.*)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_POWER_CHANGED_AT}}',
		description: 'When the power source changed (power.*)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_SLEPT_AT}}',
		description: 'When the computer went to sleep (system.wake)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_SLEEP_MINUTES}}',
		description: 'How long the computer slept, in minutes (system.wake)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_IDLE_SINCE}}',
		description: "When the agent's last work ended (agent.idle)",
		cueOnly: true,
	},
	{
		variable: '{{CUE_IDLE_MINUTES}}',
		description: 'How long the agent has been idle, in minutes (agent.idle)',
		cueOnly: true,
	},
	{ variable: '{{CUE_RUN_ID}}', description: 'Cue run UUID', cueOnly: true },
	{
		variable: '{{CUE_SOURCE_DURATION}}',
		description: 'Source run duration (ms)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_SOURCE_EXIT_CODE}}',
		description: 'Source process exit code',
		cueOnly: true,
	},
	{ variable: '{{CUE_SOURCE_OUTPUT}}', description: 'Source session output', cueOnly: true },
	{ variable: '{{CUE_SOURCE_SESSION}}', description: 'Source session name', cueOnly: true },
	{
		variable: '{{CUE_SOURCE_STATUS}}',
		description:
			'Source run status (completed/failed/timeout; for autorun.completed: completed/stopped/failed)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_SOURCE_TRIGGERED_BY}}',
		description: 'Subscription that triggered the source',
		cueOnly: true,
	},
	{ variable: '{{CUE_TRIGGER_NAME}}', description: 'Cue trigger name', cueOnly: true },
	{
		variable: '{{CUE_WEBHOOK_BODY}}',
		description: 'Webhook payload, pretty-printed JSON (webhook.received events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_WEBHOOK_DELIVERY_ID}}',
		description: 'Webhook delivery id (webhook.received events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_WEBHOOK_EVENT}}',
		description: 'Vendor event name, e.g. "pull_request" (webhook.received events)',
		cueOnly: true,
	},
	{
		variable: '{{CUE_WEBHOOK_HEADERS}}',
		description: 'Request headers as key: value lines, secrets redacted',
		cueOnly: true,
	},
	{
		variable: '{{CUE_WEBHOOK_PATH}}',
		description: 'Path segment the delivery arrived on (webhook.received events)',
		cueOnly: true,
	},
	{ variable: '{{CWD}}', description: 'Working directory' },
	{ variable: '{{DATE}}', description: 'Date (YYYY-MM-DD)' },
	{ variable: '{{DATETIME}}', description: 'Full datetime' },
	{ variable: '{{DATE_SHORT}}', description: 'Date (MM/DD/YY)' },
	{ variable: '{{DAY}}', description: 'Day of month (01-31)' },
	{ variable: '{{DOCUMENT_NAME}}', description: 'Current document name', autoRunOnly: true },
	{ variable: '{{DOCUMENT_PATH}}', description: 'Current document path', autoRunOnly: true },
	{ variable: '{{GIT_BRANCH}}', description: 'Git branch name' },
	{
		variable: '{{GOAL}}',
		description: 'Goal-Driven Auto Run objective',
		autoRunOnly: true,
	},
	{
		variable: '{{GOAL_EXIT_CRITERIA}}',
		description: 'Goal-Driven Auto Run exit criteria',
		autoRunOnly: true,
	},
	{
		variable: '{{GOAL_PERSISTENCE}}',
		description:
			'Goal-Driven Auto Run: the persistence window brief (empty when persistence is off)',
		autoRunOnly: true,
	},
	{
		variable: '{{PREDECESSOR_HANDOFF}}',
		description: "Goal-Driven Auto Run: previous iteration's handoff note (empty on the first)",
		autoRunOnly: true,
	},
	{
		variable: '{{GOAL_VERIFICATION}}',
		description:
			'Goal-Driven Auto Run: the verify command, its rules and the last rejected check (empty without one)',
		autoRunOnly: true,
	},
	{ variable: '{{GROUP_DEEP_LINK}}', description: 'Deep link to agent group (maestro://)' },
	{ variable: '{{IS_GIT_REPO}}', description: 'Is git repo (true/false)' },
	{ variable: '{{MAESTRO_CLI_PATH}}', description: 'Path to maestro-cli' },
	{
		variable: '{{LOOP_NUMBER}}',
		description: 'Loop iteration (00001, 00002...)',
		autoRunOnly: true,
	},
	{
		variable: '{{LOOP_NUMBER_HUMAN}}',
		description: 'Loop iteration, unpadded (1, 2, 3...)',
		autoRunOnly: true,
	},
	{ variable: '{{MONTH}}', description: 'Month (01-12)' },
	{
		variable: '{{PEER_AGENTS}}',
		description: 'Authorized peer agents with consult/delegate access (empty when none)',
	},
	{
		variable: '{{SYSTEM_ONE_BUDGET}}',
		description: 'System One daily budget and roughly how much is left (system prompt only)',
	},
	{
		variable: '{{SYSTEM_ONE_CALIBRATED}}',
		description: 'Whether the System One engine is calibrated (system prompt only)',
	},
	{
		variable: '{{SYSTEM_ONE_ENGINE}}',
		description: 'The System One engine that answers (system prompt only)',
	},
	{ variable: '{{TAB_DEEP_LINK}}', description: 'Deep link to agent + active tab (maestro://)' },
	{ variable: '{{TIME}}', description: 'Time (HH:MM:SS)' },
	{ variable: '{{TIMESTAMP}}', description: 'Unix timestamp (ms)' },
	{ variable: '{{TIME_SHORT}}', description: 'Time (HH:MM)' },
	{ variable: '{{TOOL_TYPE}}', description: 'Agent type' },
	{ variable: '{{WEEKDAY}}', description: 'Day of week (Monday, etc.)' },
	{ variable: '{{YEAR}}', description: 'Current year' },
];

// Filtered list excluding Auto Run-only variables (for AI Commands panel)
export const TEMPLATE_VARIABLES_GENERAL = TEMPLATE_VARIABLES.filter(
	(v) => !v.autoRunOnly && !v.cueOnly
);

/** A Cue template variable whose value a third party can write. */
export interface CueUntrustedTemplateVariable {
	/** The variable name, without braces. */
	variable: string;
	/** The `TemplateContext.cue` field the variable is substituted from. */
	contextKey: keyof NonNullable<TemplateContext['cue']>;
	/** The Cue event types that fill the variable. */
	events: readonly string[];
	/** What the text is, for a block notice. */
	description: string;
}

export const CUE_GITHUB_EVENTS = ['github.pull_request', 'github.issue', 'github.label'] as const;

/**
 * The Cue template variables that carry UNTRUSTED text: text written by
 * someone other than the user, which Cue then substitutes into a prompt or a
 * shell command. This is the one list the prompt-injection screen reads
 * (`src/shared/cue/injection-screen.ts`), so adding a variable that carries
 * outside text means adding it here.
 *
 * In: GitHub titles, bodies, comments and the head branch of a pull request
 * (the author of a fork names it), the content of a watched task file, and
 * everything a webhook sender controls, and plugin-provided event metadata.
 *
 * Out, on purpose: labels and the base branch (set by people with write access
 * to the repository), authors and URLs (a fixed character set), file paths (a
 * local file name), `{{CUE_CLI_PROMPT}}` (typed by the person who ran the
 * trigger), and `{{CUE_SOURCE_OUTPUT}}` with its per-source forms (the output
 * of the user's own upstream agent, which reads as instructions by nature and
 * would be flagged constantly).
 */
export const CUE_UNTRUSTED_TEMPLATE_VARIABLES: readonly CueUntrustedTemplateVariable[] = [
	{
		variable: 'CUE_PLUGIN_METADATA',
		contextKey: 'pluginMetadata',
		events: ['plugin.event'],
		description: 'plugin event metadata',
	},
	{
		variable: 'CUE_GH_TITLE',
		contextKey: 'ghTitle',
		events: CUE_GITHUB_EVENTS,
		description: 'pull request or issue title',
	},
	{
		variable: 'CUE_GH_BODY',
		contextKey: 'ghBody',
		events: CUE_GITHUB_EVENTS,
		description: 'pull request or issue body',
	},
	{
		variable: 'CUE_NEW_COMMENTS',
		contextKey: 'ghNewComments',
		events: CUE_GITHUB_EVENTS,
		description: 'new comments',
	},
	{
		variable: 'CUE_GH_BRANCH',
		contextKey: 'ghBranch',
		events: CUE_GITHUB_EVENTS,
		description: 'pull request head branch',
	},
	{
		variable: 'CUE_TASK_CONTENT',
		contextKey: 'taskContent',
		events: ['task.pending'],
		description: 'task file content',
	},
	{
		variable: 'CUE_TASK_LIST',
		contextKey: 'taskList',
		events: ['task.pending'],
		description: 'pending task list',
	},
	{
		variable: 'CUE_WEBHOOK_BODY',
		contextKey: 'webhookBody',
		events: ['webhook.received'],
		description: 'webhook payload',
	},
	{
		variable: 'CUE_WEBHOOK_HEADERS',
		contextKey: 'webhookHeaders',
		events: ['webhook.received'],
		description: 'webhook request headers',
	},
	{
		variable: 'CUE_WEBHOOK_EVENT',
		contextKey: 'webhookEvent',
		events: ['webhook.received'],
		description: 'webhook event name',
	},
	{
		variable: 'CUE_WEBHOOK_DELIVERY_ID',
		contextKey: 'webhookDeliveryId',
		events: ['webhook.received'],
		description: 'webhook delivery id',
	},
];

/**
 * The untrusted variables a set of templates references, in list order.
 * Matching is case-insensitive, the same as {@link substituteTemplateVariables}:
 * a variable this misses would still be substituted.
 */
export function findCueUntrustedTemplateVariables(
	templates: readonly (string | undefined | null)[]
): CueUntrustedTemplateVariable[] {
	const text = templates
		.filter((template): template is string => typeof template === 'string')
		.join('\n')
		.toUpperCase();
	if (!text.includes('{{')) return [];
	return CUE_UNTRUSTED_TEMPLATE_VARIABLES.filter((entry) => text.includes(`{{${entry.variable}}}`));
}

/** Whether an event type fills any untrusted variable. */
export function cueEventCarriesUntrustedText(eventType: string): boolean {
	return CUE_UNTRUSTED_TEMPLATE_VARIABLES.some((entry) => entry.events.includes(eventType));
}

/**
 * Drop the variables of every Encore Feature that is switched off, for the
 * pickers and help panels that LIST variables. Substitution is unaffected: a
 * prompt that already names one still resolves it (to an empty string).
 */
export function availableTemplateVariables<T extends { encoreFlag?: string; cueOnly?: boolean }>(
	variables: readonly T[],
	encoreFeatures: unknown
): T[] {
	const flags = resolveEncoreFeatures(encoreFeatures);
	return variables.filter((v) => {
		const flag = v.encoreFlag ?? (v.cueOnly ? 'maestroCue' : undefined);
		return !flag || flags[flag as keyof EncoreFeatureDefaults] === true;
	});
}

/** How {@link substituteTemplateVariables} writes each value into the template. */
export interface TemplateSubstitutionOptions {
	/**
	 * Returns the text that replaces one placeholder. Called once per
	 * placeholder that resolves, left to right, with the value, the upper-case
	 * variable name, and where the placeholder sits in the template (`end` is
	 * exclusive). Absent: the value itself. Unknown placeholders never reach
	 * it; they stay literal.
	 */
	renderValue?: (value: string, name: string, span: { start: number; end: number }) => string;
}

/**
 * Substitute template variables in a string with actual values
 */
export function substituteTemplateVariables(
	template: string,
	context: TemplateContext,
	options: TemplateSubstitutionOptions = {}
): string {
	const {
		session,
		gitBranch,
		groupName,
		groupId,
		activeTabId,
		autoRunFolder,
		loopNumber,
		documentName,
		documentPath,
		goal,
		goalExitCriteria,
		predecessorHandoff,
		goalPersistence,
		goalVerification,
		historyFilePath,
		journeyFilePath,
		computerHistoryDir,
		maestroRunPath,
		conductorProfile,
	} = context;
	const now = context.now ?? new Date();
	// How this agent invokes the CLI. Resolved once: it is {{MAESTRO_CLI_PATH}},
	// and the {{PEER_AGENTS}} block writes it into the commands it teaches.
	const maestroCliCommand = context.maestroCliPath
		? `node "${context.maestroCliPath}"`
		: getMaestroCLIPath();

	// Build replacements map
	const replacements: Record<string, string> = {
		// Conductor variables (the Maestro user)
		CONDUCTOR_PROFILE: conductorProfile || '',

		// Agent variables
		AGENT_ID: session.id,
		AGENT_NAME: session.name,
		AGENT_PATH: session.fullPath || session.projectRoot || session.cwd,
		AGENT_GROUP: groupName || '',
		AGENT_SESSION_ID: session.agentSessionId || '',
		AGENT_HISTORY_PATH: historyFilePath || '',
		AGENT_JOURNEY_PATH: journeyFilePath || '',
		COMPUTER_HISTORY_DIR: computerHistoryDir || '',
		MAESTRO_RUN_PATH: maestroRunPath || '',
		// The AI tab this spawn belongs to. Empty for headless spawns (CLI send,
		// playbooks, Cue) that have no desktop tab of their own.
		TAB_ID: activeTabId || '',
		TAB_NAME: session.name,
		TOOL_TYPE: session.toolType,

		// Path variables
		CWD: session.cwd,
		// Renders the whole "## Additional Directories" section, or '' when the
		// agent has no grants - an empty heading reads like a failed load.
		ADDITIONAL_DIRECTORIES: formatAdditionalDirectoriesForPrompt(session.additionalDirectories),
		// Renders the whole "## Peer Agents" section, or '' when the builder
		// passed no roster. The block is given the agent's id and CLI command as
		// plain text: {{AGENT_ID}} is replaced before this key, so a placeholder
		// emitted here would reach the agent unexpanded.
		PEER_AGENTS: formatPeerAgentsForPrompt(context.peerRoster ?? [], {
			agentId: session.id,
			cliCommand: maestroCliCommand,
			budget: context.consultBudget,
			leadsGroup: context.peerLeadsGroup,
		}),
		AUTORUN_FOLDER:
			autoRunFolder ||
			session.autoRunFolderPath ||
			`${session.fullPath || session.projectRoot || session.cwd}/.maestro/playbooks`,
		// Deliberately NOT defaulted: the desktop falls back to `<parent>/worktrees`
		// only inside its own create flow. An agent told a guessed path would
		// `git worktree add` there by hand, and that worktree is exactly the kind
		// the app never learns about. Empty means "use create-worktree".
		WORKTREE_BASE_PATH: session.worktreeConfig?.basePath || '',

		// Aliases (not documented in TEMPLATE_VARIABLES but still supported for internal use and backwards compatibility)
		SESSION_ID: session.id,
		SESSION_NAME: session.name, // Alias for TAB_NAME
		PROJECT_PATH: session.fullPath || session.projectRoot || session.cwd,
		PROJECT_NAME:
			(session.fullPath || session.projectRoot || session.cwd)
				.split(/[/\\]/)
				.filter(Boolean)
				.pop() || '',

		// Document variables (for Auto Run)
		DOCUMENT_NAME: documentName || '',
		DOCUMENT_PATH: documentPath || '',

		// Goal-Driven Auto Run variables
		GOAL: goal || '',
		GOAL_EXIT_CRITERIA: goalExitCriteria || '',
		// Pre-formatted handoff from the prior iteration; empty when there is none.
		PREDECESSOR_HANDOFF: predecessorHandoff || '',
		// Pre-formatted persistence brief; empty when the run does not persist.
		GOAL_PERSISTENCE: goalPersistence || '',

		// Loop tracking (1-indexed, defaults to 1 if not in loop mode, 5-digit padded)
		LOOP_NUMBER: String(loopNumber ?? 1).padStart(5, '0'),
		// Same iteration counter without zero-padding, for human-readable display
		// (e.g. the Goal-Driven prompt's "Iteration: 3").
		LOOP_NUMBER_HUMAN: String(loopNumber ?? 1),

		// Date/Time variables
		DATE: now.toISOString().split('T')[0],
		TIME: now.toTimeString().split(' ')[0],
		DATETIME: `${now.toISOString().split('T')[0]} ${now.toTimeString().split(' ')[0]}`,
		TIMESTAMP: String(now.getTime()),
		DATE_SHORT: `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}/${String(now.getFullYear()).slice(-2)}`,
		TIME_SHORT: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
		YEAR: String(now.getFullYear()),
		MONTH: String(now.getMonth() + 1).padStart(2, '0'),
		DAY: String(now.getDate()).padStart(2, '0'),
		WEEKDAY: now.toLocaleDateString('en-US', { weekday: 'long' }),

		// Git variables
		GIT_BRANCH: gitBranch || '',
		IS_GIT_REPO: String(session.isGitRepo ?? false),

		// Deep link variables
		AGENT_DEEP_LINK: buildSessionDeepLink(session.id),
		TAB_DEEP_LINK: buildSessionDeepLink(session.id, activeTabId),
		GROUP_DEEP_LINK: groupId ? buildGroupDeepLink(groupId) : '',

		// Context variables
		CONTEXT_USAGE: String(session.contextUsage || 0),

		// Maestro variables
		MAESTRO_CLI_PATH: maestroCliCommand,

		// System One variables (set by a system prompt builder; empty otherwise)
		SYSTEM_ONE_ENGINE: context.systemOne?.engine || '',
		SYSTEM_ONE_CALIBRATED: context.systemOne?.calibrated || '',
		SYSTEM_ONE_BUDGET: context.systemOne?.budget || '',

		// Cue variables
		CUE_PLUGIN_ID: context.cue?.pluginId ?? '',
		CUE_PLUGIN_TOPIC: context.cue?.pluginTopic ?? '',
		CUE_PLUGIN_EVENT_ID: context.cue?.pluginEventId ?? '',
		CUE_PLUGIN_METADATA: context.cue?.pluginMetadata ?? '',
		CUE_EVENT_TYPE: context.cue?.eventType || '',
		CUE_EVENT_TIMESTAMP: context.cue?.eventTimestamp || '',
		CUE_TRIGGER_NAME: context.cue?.triggerName || '',
		CUE_RUN_ID: context.cue?.runId || '',
		CUE_FILE_PATH: context.cue?.filePath || '',
		CUE_FILE_NAME: context.cue?.fileName || '',
		CUE_FILE_DIR: context.cue?.fileDir || '',
		CUE_FILE_EXT: context.cue?.fileExt || '',
		CUE_FILE_CHANGE_TYPE: context.cue?.fileChangeType || '',
		CUE_SOURCE_SESSION: context.cue?.sourceSession || '',
		CUE_SOURCE_OUTPUT: context.cue?.sourceOutput || '',
		CUE_SOURCE_STATUS: context.cue?.sourceStatus || '',
		CUE_SOURCE_EXIT_CODE: context.cue?.sourceExitCode || '',
		CUE_SOURCE_DURATION: context.cue?.sourceDuration || '',
		CUE_SOURCE_TRIGGERED_BY: context.cue?.sourceTriggeredBy || '',

		// Cue autorun.completed variables
		CUE_AUTORUN_STATUS: context.cue?.autoRunStatus || '',
		CUE_AUTORUN_DOCS: context.cue?.autoRunDocs || '',
		CUE_AUTORUN_COMPLETED_TASKS: context.cue?.autoRunCompletedTasks || '',
		CUE_AUTORUN_TOTAL_TASKS: context.cue?.autoRunTotalTasks || '',

		// Cue task variables
		CUE_TASK_FILE: context.cue?.taskFile || '',
		CUE_TASK_FILE_NAME: context.cue?.taskFileName || '',
		CUE_TASK_FILE_DIR: context.cue?.taskFileDir || '',
		CUE_TASK_COUNT: context.cue?.taskCount || '',
		CUE_TASK_LIST: context.cue?.taskList || '',
		CUE_TASK_CONTENT: context.cue?.taskContent || '',

		// Cue GitHub variables
		CUE_GH_TYPE: context.cue?.ghType || '',
		CUE_GH_NUMBER: context.cue?.ghNumber || '',
		CUE_GH_TITLE: context.cue?.ghTitle || '',
		CUE_GH_AUTHOR: context.cue?.ghAuthor || '',
		CUE_GH_URL: context.cue?.ghUrl || '',
		CUE_GH_BODY: context.cue?.ghBody || '',
		CUE_GH_LABELS: context.cue?.ghLabels || '',
		CUE_GH_STATE: context.cue?.ghState || '',
		CUE_GH_REPO: context.cue?.ghRepo || '',
		CUE_GH_BRANCH: context.cue?.ghBranch || '',
		CUE_GH_BASE_BRANCH: context.cue?.ghBaseBranch || '',
		CUE_GH_ASSIGNEES: context.cue?.ghAssignees || '',
		CUE_GH_MERGED_AT: context.cue?.ghMergedAt || '',
		CUE_GH_LABEL: context.cue?.ghLabel || '',
		CUE_GH_LABEL_ACTOR: context.cue?.ghLabelActor || '',
		CUE_GH_LABELED_AT: context.cue?.ghLabeledAt || '',
		CUE_NEW_COMMENTS: context.cue?.ghNewComments || '',
		CUE_GH_IS_RETRIGGER: context.cue?.ghIsRetrigger || '',
		CUE_GH_RETRIGGER_COUNT: context.cue?.ghRetriggerCount || '',
		CUE_CLI_PROMPT: context.cue?.cliPrompt || '',
		CUE_SOURCE_AGENT_ID: context.cue?.sourceAgentId || '',
		CUE_FROM_AGENT: context.cue?.fromAgent || '',

		// Cue time.once variables
		CUE_FIRE_AT: context.cue?.fireAt || '',

		// Cue presence variables
		CUE_PRESENCE_REASON: context.cue?.presenceReason || '',
		CUE_AWAY_SINCE: context.cue?.awaySince || '',
		CUE_AWAY_MINUTES: context.cue?.awayMinutes || '',

		// Cue power variables
		CUE_POWER_SOURCE: context.cue?.powerSource || '',
		CUE_POWER_CHANGED_AT: context.cue?.powerChangedAt || '',

		// Cue wake and idle variables
		CUE_SLEPT_AT: context.cue?.sleptAt || '',
		CUE_SLEEP_MINUTES: context.cue?.sleepMinutes || '',
		CUE_IDLE_SINCE: context.cue?.idleSince || '',
		CUE_IDLE_MINUTES: context.cue?.idleMinutes || '',

		// Cue webhook.received variables
		CUE_WEBHOOK_PATH: context.cue?.webhookPath || '',
		CUE_WEBHOOK_EVENT: context.cue?.webhookEvent || '',
		CUE_WEBHOOK_DELIVERY_ID: context.cue?.webhookDeliveryId || '',
		CUE_WEBHOOK_BODY: context.cue?.webhookBody || '',
		CUE_WEBHOOK_HEADERS: context.cue?.webhookHeaders || '',

		// Last on purpose: it carries raw command output, and a value is scanned for
		// every variable listed after it.
		GOAL_VERIFICATION: goalVerification || '',
	};

	// Add dynamic per-source output variables from the Cue context.
	// The context builder populates `output_<NAME>` and `forwarded_<NAME>`
	// keys from the event payload's perSourceOutputs / forwardedOutputs maps.
	// We expose them as {{CUE_OUTPUT_<NAME>}} and {{CUE_FORWARDED_<NAME>}}.
	if (context.cue) {
		for (const [key, value] of Object.entries(context.cue)) {
			if (key.startsWith('output_') && typeof value === 'string') {
				replacements[`CUE_${key.toUpperCase()}`] = value;
			} else if (key.startsWith('forwarded_') && typeof value === 'string') {
				replacements[`CUE_${key.toUpperCase()}`] = value;
			}
		}
	}

	// Match the original template once: inserted context is literal data, even
	// when it contains another placeholder or a replacement pattern like `$&`.
	// Looking up the whole name also keeps dynamic Cue names literal instead
	// of interpreting punctuation in those names as regular expressions.
	const { renderValue } = options;
	return template.replace(/\{\{([^{}]+)\}\}/g, (match, name: string, offset: number) => {
		const key = name.toUpperCase();
		if (!Object.prototype.hasOwnProperty.call(replacements, key)) return match;
		const value = replacements[key];
		return renderValue
			? renderValue(value, key, { start: offset, end: offset + match.length })
			: value;
	});
}
