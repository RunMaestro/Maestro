/**
 * Shared Prompt Definitions
 *
 * Single source of truth for prompt IDs, filenames, descriptions, and categories.
 * Imported by both the Electron prompt-manager and the CLI prompt loader,
 * so neither needs to hardcode its own mapping.
 */

import { resolveEncoreFeatures, type EncoreFeatureDefaults } from './encoreFeatureDefaults';
import {
	SYSTEM_ONE_GUIDE_PROMPT_CATEGORY,
	systemOneGuidePromptDefinitions,
} from './local-models/system-one-guide';
import {
	SYSTEM_ONE_REFERENCE_PROMPT_ID,
	SYSTEM_ONE_SYSTEM_PROMPT_ID,
} from './local-models/system-one-prompt';

// ============================================================================
// Types
// ============================================================================

export interface PromptDefinition {
	id: string;
	filename: string;
	description: string;
	category: string;
	/**
	 * Encore Feature this prompt belongs to. Settings -> Maestro Prompts leaves
	 * it out while that feature is off (see `isPromptAvailable`). It does not
	 * change loading: agents and `maestro-cli prompts get` still resolve it.
	 */
	encoreFlag?: keyof EncoreFeatureDefaults;
}

// ============================================================================
// Prompt Definitions
// ============================================================================

export const CORE_PROMPTS: PromptDefinition[] = [
	// Wizard
	{
		id: 'wizard-system',
		filename: 'wizard-system.md',
		description: 'Main wizard conversation system prompt',
		category: 'wizard',
	},
	{
		id: 'wizard-system-continuation',
		filename: 'wizard-system-continuation.md',
		description: 'Wizard continuation prompt',
		category: 'wizard',
	},
	{
		id: 'wizard-document-generation',
		filename: 'wizard-document-generation.md',
		description: 'Wizard document generation prompt',
		category: 'wizard',
	},
	// Inline Wizard
	{
		id: 'wizard-inline-system',
		filename: 'wizard-inline-system.md',
		description: 'Inline wizard system prompt',
		category: 'inline-wizard',
	},
	{
		id: 'wizard-inline-iterate',
		filename: 'wizard-inline-iterate.md',
		description: 'Inline wizard iteration prompt',
		category: 'inline-wizard',
	},
	{
		id: 'wizard-inline-new',
		filename: 'wizard-inline-new.md',
		description: 'Inline wizard new session prompt',
		category: 'inline-wizard',
	},
	{
		id: 'wizard-inline-iterate-generation',
		filename: 'wizard-inline-iterate-generation.md',
		description: 'Inline wizard iteration generation',
		category: 'inline-wizard',
	},
	// AutoRun
	{
		id: 'autorun-default',
		filename: 'autorun-default.md',
		description: 'Default Auto Run behavior prompt',
		category: 'autorun',
	},
	{
		id: 'autorun-goal',
		filename: 'autorun-goal.md',
		description: 'Goal-Driven Auto Run behavior prompt',
		category: 'autorun',
	},
	{
		id: 'autorun-synopsis',
		filename: 'autorun-synopsis.md',
		description: 'Auto Run synopsis generation prompt',
		category: 'autorun',
	},
	{
		id: 'autorun-per-task',
		filename: 'autorun-per-task.md',
		description:
			'Task-selection block injected into {{TASK_SELECTION_BLOCK}} when Fresh Context Per is set to Task',
		category: 'autorun',
	},
	{
		id: 'autorun-per-document',
		filename: 'autorun-per-document.md',
		description:
			'Task-selection block injected into {{TASK_SELECTION_BLOCK}} when Fresh Context Per is set to Document',
		category: 'autorun',
	},
	{
		id: 'autorun-document',
		filename: 'autorun-document.md',
		description:
			'Names the task document ({{DOCUMENT_PATH}}). Ends the default Auto Run prompt, and is appended to a playbook prompt that never names the document',
		category: 'autorun',
	},
	// Commands
	{
		id: 'image-only-default',
		filename: 'image-only-default.md',
		description: 'Default prompt for image-only messages',
		category: 'commands',
	},
	{
		id: 'commit-command',
		filename: 'commit-command.md',
		description: 'Git commit command prompt',
		category: 'commands',
	},
	{
		id: 'ai-command',
		filename: 'ai-command.md',
		description:
			'AI command mode: turns a plain-English request into one shell command line for confirmation',
		category: 'commands',
	},
	{
		id: 'ai-command-local',
		filename: 'ai-command-local.md',
		description:
			'AI command mode for a small local model or endpoint: short, and answers as JSON with the command and one sentence on what it does',
		category: 'commands',
	},
	{
		id: 'git-draft-pr-local',
		filename: 'git-draft-pr-local.md',
		description:
			'Pull request draft for a small local model or endpoint: writes a title and body from the branch commits and diff summary, as JSON',
		category: 'commands',
	},
	{
		id: 'spoken-notice-local',
		filename: 'spoken-notice-local.md',
		description:
			'Spoken notice summary for a small local model or endpoint: one short clause, read aloud when an agent finishes a turn, as JSON',
		category: 'commands',
	},
	{
		id: 'tab-cleanup-local',
		filename: 'tab-cleanup-local.md',
		description:
			'Tab cleanup suggestions for a small local model or endpoint: reads one line of facts per tab and suggests which to close, snooze, or wake, as JSON',
		category: 'commands',
	},
	{
		id: 'auto-drive',
		filename: 'auto-drive.md',
		description:
			"Auto Drive: reads the end of a turn against an agent's Auto Drive instructions, and answers whether to send one more message and what it says, as JSON",
		category: 'commands',
	},
	{
		id: 'auto-drive-filter',
		filename: 'auto-drive-filter.md',
		description:
			"Auto Drive filter: reads an agent's Auto Drive instructions when they are saved, and writes the word patterns that pick the replies they act on, with test replies, as JSON",
		category: 'commands',
	},
	{
		id: 'refusal-check',
		filename: 'refusal-check.md',
		description:
			'Refusal check: reads a finished reply that a word search flagged, and answers whether the agent declined a step and which one, as JSON',
		category: 'commands',
	},
	{
		id: 'delegation-summary',
		filename: 'delegation-summary.md',
		description:
			'Delegation summaries: reads the hand-offs one chat made to other agents and their reports, and writes what each got done and what still needs the user, as JSON',
		category: 'commands',
	},
	{
		id: 'cue-gate-local',
		filename: 'cue-gate-local.md',
		description:
			'Cue gate for a small local model or endpoint: reads a subscription gate condition and one event, and answers whether the run should start, as JSON',
		category: 'commands',
	},
	{
		id: 'token-proxy-local',
		filename: 'token-proxy-local.md',
		description:
			'Token proxy summary for a small local model or endpoint: shortens one piece of a large tool result, keeping paths, identifiers, numbers and errors',
		category: 'commands',
	},
	{
		id: 'system-one-judge-local',
		filename: 'system-one-judge-local.md',
		description:
			'System One local judge for a small local model or endpoint: reads a state and one typed question (yes or no, pick one, rate on a rubric), and answers as JSON',
		category: 'commands',
	},
	// System One guide for agents: one prompt per topic (`system-one-guide-<topic>`)
	// and per recipe (`system-one-example-<name>`), declared once in
	// `SYSTEM_ONE_GUIDE_TOPICS` and `SYSTEM_ONE_EXAMPLES`.
	...systemOneGuidePromptDefinitions(),
	// System One (core system-prompt section): what every local agent is told
	// while a System One request from it would be answered.
	{
		id: SYSTEM_ONE_SYSTEM_PROMPT_ID,
		filename: 'system-one-system.md',
		description:
			'System One section appended to a local agent system prompt while a System One request from that agent would be answered',
		category: SYSTEM_ONE_GUIDE_PROMPT_CATEGORY,
	},
	{
		id: 'federation-settings-merge',
		filename: 'federation-settings-merge.md',
		description:
			'Federation settings conflict: proposes one merged text from the host and local versions of a field',
		category: 'commands',
	},
	// Per-agent prompt preambles
	{
		id: 'copilot-preamble',
		filename: 'copilot-preamble.md',
		description:
			'Prepended to every Copilot-CLI batch prompt to push back on premature task_complete and produce a richer summary',
		category: 'agent-preambles',
	},
	// System
	{
		id: 'maestro-system-prompt',
		filename: 'maestro-system-prompt.md',
		description: 'Maestro system context prompt',
		category: 'system',
	},
	{
		id: 'ssh-remote-system',
		filename: 'ssh-remote-system.md',
		description:
			"Section appended to every SSH-remote agent system prompt: its shell cannot reach this Maestro, so it starts Auto Runs through the remote host's own Maestro, never for anything on the user's screen",
		category: 'system',
	},
	// Pianola (autonomous manager agent)
	{
		id: 'pianola-system',
		filename: 'pianola-system.md',
		description: 'Pianola manager agent system prompt (appended for the pinned Pianola agent)',
		category: 'pianola',
		encoreFlag: 'pianola',
	},
	{
		id: 'pianola-turn',
		filename: 'pianola-turn.md',
		description: 'How Pianola reads a finished turn: done, go on, or leave it to you',
		category: 'pianola',
		encoreFlag: 'pianola',
	},
	{
		id: 'pianola-turn-limits',
		filename: 'pianola-turn-limits.md',
		description:
			'What an agent is told with every turn Pianola starts: what is allowed and what to leave',
		category: 'pianola',
		encoreFlag: 'pianola',
	},
	{
		id: 'pianola-allowed',
		filename: 'pianola-allowed.md',
		description: 'Reads once what saved Pianola instructions allow, to show it beside them',
		category: 'pianola',
		encoreFlag: 'pianola',
	},
	// Computer History (first-party plugin system-prompt section)
	{
		id: 'computer-history-system',
		filename: 'computer-history-system.md',
		description:
			'Computer History section appended to every local agent system prompt while the feature is on',
		category: 'computer-history',
		encoreFlag: 'computerHistory',
	},
	{
		id: 'computer-history-digest-local',
		filename: 'computer-history-digest-local.md',
		description:
			'Computer History digest for a small local model or endpoint: summarizes one piece of the activity record, or the notes and digests made from it, as markdown bullets',
		category: 'computer-history',
		encoreFlag: 'computerHistory',
	},
	// Concerto (first-party plugin system-prompt section)
	{
		id: 'concerto-system',
		filename: 'concerto-system.md',
		description:
			'Concerto routing section appended to every agent system prompt while the feature is on',
		category: 'concerto',
		encoreFlag: 'concerto',
	},
	// Maestro Cue (first-party plugin system-prompt section)
	{
		id: 'cue-system',
		filename: 'cue-system.md',
		description:
			'Maestro Cue section appended to every agent system prompt while the feature is on: routing, scheduling, and duty lookup',
		category: 'system',
		encoreFlag: 'maestroCue',
	},
	// Concerto views and the designer workflow (include, read from concerto-system)
	{
		id: '_concerto',
		filename: '_concerto.md',
		description:
			'Concerto guide: cadenza and movement commands, block specs, HTML mockups, and the designer workflow',
		category: 'includes',
		encoreFlag: 'concerto',
	},
	// MaestroRun (first-party plugin system-prompt section, macOS only)
	{
		id: 'maestro-run-system',
		filename: 'maestro-run-system.md',
		description:
			'MaestroRun section appended to every local agent system prompt once the launcher is installed and holds Full Disk Access',
		category: 'maestro-run',
		encoreFlag: 'maestroRun',
	},
	// Group Chat
	{
		id: 'group-chat-moderator-system',
		filename: 'group-chat-moderator-system.md',
		description: 'Group chat moderator system prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-workflow-planning',
		filename: 'group-chat-workflow-planning.md',
		description: 'Group chat workflow planning prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-workflow-stage',
		filename: 'group-chat-workflow-stage.md',
		description: 'Group chat workflow stage execution prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-moderator-synthesis',
		filename: 'group-chat-moderator-synthesis.md',
		description: 'Group chat synthesis prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-participant',
		filename: 'group-chat-participant.md',
		description: 'Group chat participant prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-participant-request',
		filename: 'group-chat-participant-request.md',
		description: 'Group chat participant request prompt',
		category: 'group-chat',
	},
	{
		id: 'group-chat-participant-continuation',
		filename: 'group-chat-participant-continuation.md',
		description:
			'Group chat participant request prompt for resumed sessions (no identity preamble)',
		category: 'group-chat',
	},
	// Context
	{
		id: 'context-grooming',
		filename: 'context-grooming.md',
		description: 'Context grooming prompt',
		category: 'context',
	},
	{
		id: 'context-transfer',
		filename: 'context-transfer.md',
		description: 'Context transfer prompt',
		category: 'context',
	},
	{
		id: 'context-summarize',
		filename: 'context-summarize.md',
		description: 'Context summarization prompt',
		category: 'context',
	},
	{
		id: 'cross-agent-consult-pending',
		filename: 'cross-agent-consult-pending.md',
		description:
			'Appended to a turn that @mentions another agent mid-message: the consult is running in parallel, so work but do not finish yet',
		category: 'context',
	},
	{
		id: 'cross-agent-consult-reply',
		filename: 'cross-agent-consult-reply.md',
		description:
			'The continuation Maestro sends once every consult has replied: the replies verbatim, then finish the answer',
		category: 'context',
	},
	{
		id: 'cross-agent-consult-first',
		filename: 'cross-agent-consult-first.md',
		description:
			'The turn Maestro sends after a consult the user asked to run FIRST: the replies verbatim, then the message to answer',
		category: 'context',
	},
	{
		id: 'cross-agent-handoff-pending',
		filename: 'cross-agent-handoff-pending.md',
		description:
			'Appended to a turn whose result the user asked to send to another agent: the final answer is forwarded when the turn ends',
		category: 'context',
	},
	// System (UI/meta)
	{
		id: 'tab-naming',
		filename: 'tab-naming.md',
		description: 'Tab naming prompt',
		category: 'system',
	},
	{
		id: 'group-chat-participant-summary-local',
		filename: 'group-chat-participant-summary-local.md',
		description:
			'Group chat participant summary for a small local model or endpoint: read from the chat log, short',
		category: 'system',
	},
	{
		id: 'tab-naming-local',
		filename: 'tab-naming-local.md',
		description:
			'Tab naming prompt for a small local model or endpoint: short, and answers as JSON',
		category: 'system',
	},
	{
		id: 'quick-chat-route',
		filename: 'quick-chat-route.md',
		description:
			'Quick Chat routing: picks which existing conversation a new message continues, or that it starts a new one',
		category: 'system',
		encoreFlag: 'quickChat',
	},
	{
		id: 'director-notes',
		filename: 'director-notes.md',
		description: "Director's Notes prompt",
		category: 'system',
		encoreFlag: 'directorNotes',
	},
	{
		id: 'director-notes-local',
		filename: 'director-notes-local.md',
		description:
			"Director's Notes prompt for a local model or endpoint: the history arrives inline, no file tools",
		category: 'system',
		encoreFlag: 'directorNotes',
	},
	{
		id: 'voice-system',
		filename: 'voice-system.md',
		description: 'Voice section appended to agent system prompts while A Cappella is on',
		category: 'system',
		encoreFlag: 'aCappella',
	},
	{
		id: 'acappella-router',
		filename: 'acappella-router.md',
		description:
			'A Cappella Conductor routing prompt: which agent a spoken instruction is for, and which tab it belongs in',
		category: 'system',
		encoreFlag: 'aCappella',
	},
	{
		id: 'acappella-handoff',
		filename: 'acappella-handoff.md',
		description:
			'A Cappella hand-off: gives a spoken request about Maestro itself to an agent that carries it out with maestro-cli',
		category: 'system',
		encoreFlag: 'aCappella',
	},
	{
		id: 'acappella-translator',
		filename: 'acappella-translator.md',
		description:
			"A Cappella conversational translator: rewrites an agent's written answer as spoken conversation",
		category: 'system',
		encoreFlag: 'aCappella',
	},
	{
		id: 'feedback',
		filename: 'feedback.md',
		description: 'Feedback prompt',
		category: 'system',
	},
	{
		id: 'feedback-conversation',
		filename: 'feedback-conversation.md',
		description: 'Feedback conversation prompt',
		category: 'system',
	},
	// Includes - reusable blocks referenced from other prompts via {{INCLUDE:name}}.
	// Filenames are leading-underscore by convention; id matches filename stem.
	{
		id: '_toc',
		filename: '_toc.md',
		description: 'Table of contents listing all include files and when to pull them',
		category: 'includes',
	},
	{
		id: '_interface-primitives',
		filename: '_interface-primitives.md',
		description: 'Read / Write / Peek / Poke access model and intent→action routing list',
		category: 'includes',
	},
	{
		id: '_terminals',
		filename: '_terminals.md',
		description:
			'Native terminal tabs: when to open one, and the open / send / read / list commands',
		category: 'includes',
	},
	{
		id: '_media-playback',
		filename: '_media-playback.md',
		description: 'Audio and video through the floating media player: playlists, queueing, streams',
		category: 'includes',
	},
	{
		id: '_documentation-index',
		filename: '_documentation-index.md',
		description: 'Curated table of external Maestro documentation URLs',
		category: 'includes',
	},
	{
		id: '_history-format',
		filename: '_history-format.md',
		description: 'JSON schema of session history entries at {{AGENT_HISTORY_PATH}}',
		category: 'includes',
	},
	{
		id: '_autorun-playbooks',
		filename: '_autorun-playbooks.md',
		description:
			'Spec for Auto Run documents (playbooks): file naming, task format, and Playbook Exchange',
		category: 'includes',
	},
	{
		id: '_maestro-cli',
		filename: '_maestro-cli.md',
		description: 'Full `maestro-cli` reference covering settings, agents, playbooks, and more',
		category: 'includes',
	},
	{
		id: '_maestro-cue',
		filename: '_maestro-cue.md',
		description:
			'Maestro Cue reference: event types, `maestro-cue.yaml` schema, pipeline topologies, and template variables',
		category: 'includes',
		encoreFlag: 'maestroCue',
	},
	{
		id: SYSTEM_ONE_REFERENCE_PROMPT_ID,
		filename: '_system-one.md',
		description:
			'System One reference for agents: every `maestro-cli s1` verb and flag, the output shapes, exit codes, limits and pitfalls',
		category: 'includes',
	},
	{
		id: '_computer-history',
		filename: '_computer-history.md',
		description:
			'Computer History guide: CLI queries, event meanings, untrusted-content and privacy rules',
		category: 'includes',
		encoreFlag: 'computerHistory',
	},
	{
		id: '_maestro-run',
		filename: '_maestro-run.md',
		description:
			'MaestroRun guide: when to use the launcher, its commands and exit codes, and the approval rule',
		category: 'includes',
		encoreFlag: 'maestroRun',
	},
	{
		id: '_agent-modals',
		filename: '_agent-modals.md',
		description:
			'Agent modals (maestro-cli modal): when to open one, block and HTML vocabulary, style guide',
		category: 'includes',
	},
	{
		id: '_desktop-instrumentation',
		filename: '_desktop-instrumentation.md',
		description:
			'Desktop app instrumentation over CDP: CDP-accessible apps, finding a debug port, safety rules',
		category: 'includes',
	},
	{
		id: '_file-access-rules',
		filename: '_file-access-rules.md',
		description: 'Agent write restrictions and Auto Run folder carve-out',
		category: 'includes',
	},
	{
		id: '_file-access-wizard',
		filename: '_file-access-wizard.md',
		description: 'Wizard-only file restrictions (writes limited to Auto Run folder)',
		category: 'includes',
	},
	{
		id: '_rich-chat-rendering',
		filename: '_rich-chat-rendering.md',
		description:
			'What the chat renderer draws (Mermaid, inline SVG, images, KaTeX, callouts) and what it strips',
		category: 'includes',
	},
	{
		id: '_autorun-delegation',
		filename: '_autorun-delegation.md',
		description:
			'How an Auto Run task hands work to other agents and gets the result back (both modes)',
		category: 'includes',
	},
	{
		id: '_director-notes-output',
		filename: '_director-notes-output.md',
		description:
			"Director's Notes output contract: the JSON narrative shape, its sections and the final-message rules",
		category: 'includes',
		encoreFlag: 'directorNotes',
	},
	{
		id: '_wizard-rich-replies',
		filename: '_wizard-rich-replies.md',
		description: 'Tells a wizard to draw mockups and diagrams inside its JSON `message`',
		category: 'includes',
	},
];

/**
 * Prompt IDs as constants for type-safe usage.
 */
/**
 * Whether Settings -> Maestro Prompts lists a prompt: false only for one whose
 * Encore Feature is switched off. Unknown ids (plugin prompts) are available.
 */
export function isPromptAvailable(promptId: string, encoreFeatures: unknown): boolean {
	const flag = CORE_PROMPTS.find((def) => def.id === promptId)?.encoreFlag;
	return !flag || resolveEncoreFeatures(encoreFeatures)[flag];
}

export const PROMPT_IDS = {
	// Wizard
	WIZARD_SYSTEM: 'wizard-system',
	WIZARD_SYSTEM_CONTINUATION: 'wizard-system-continuation',
	WIZARD_DOCUMENT_GENERATION: 'wizard-document-generation',
	// Inline Wizard
	WIZARD_INLINE_SYSTEM: 'wizard-inline-system',
	WIZARD_INLINE_ITERATE: 'wizard-inline-iterate',
	WIZARD_INLINE_NEW: 'wizard-inline-new',
	WIZARD_INLINE_ITERATE_GENERATION: 'wizard-inline-iterate-generation',
	// AutoRun
	AUTORUN_DEFAULT: 'autorun-default',
	AUTORUN_GOAL: 'autorun-goal',
	AUTORUN_SYNOPSIS: 'autorun-synopsis',
	AUTORUN_PER_TASK: 'autorun-per-task',
	AUTORUN_PER_DOCUMENT: 'autorun-per-document',
	AUTORUN_DOCUMENT: 'autorun-document',
	// Commands
	IMAGE_ONLY_DEFAULT: 'image-only-default',
	COMMIT_COMMAND: 'commit-command',
	AI_COMMAND: 'ai-command',
	AI_COMMAND_LOCAL: 'ai-command-local',
	GIT_DRAFT_PR_LOCAL: 'git-draft-pr-local',
	TAB_CLEANUP_LOCAL: 'tab-cleanup-local',
	SPOKEN_NOTICE_LOCAL: 'spoken-notice-local',
	AUTO_DRIVE: 'auto-drive',
	AUTO_DRIVE_FILTER: 'auto-drive-filter',
	REFUSAL_CHECK: 'refusal-check',
	DELEGATION_SUMMARY: 'delegation-summary',
	CUE_GATE_LOCAL: 'cue-gate-local',
	TOKEN_PROXY_LOCAL: 'token-proxy-local',
	SYSTEM_ONE_JUDGE_LOCAL: 'system-one-judge-local',
	// System One (core system-prompt section)
	SYSTEM_ONE_SYSTEM: SYSTEM_ONE_SYSTEM_PROMPT_ID,
	FEDERATION_SETTINGS_MERGE: 'federation-settings-merge',
	// Per-agent prompt preambles
	COPILOT_PREAMBLE: 'copilot-preamble',
	// System
	MAESTRO_SYSTEM_PROMPT: 'maestro-system-prompt',
	SSH_REMOTE_SYSTEM: 'ssh-remote-system',
	// Pianola
	PIANOLA_SYSTEM: 'pianola-system',
	// A Cappella
	VOICE_SYSTEM: 'voice-system',
	PIANOLA_TURN: 'pianola-turn',
	PIANOLA_TURN_LIMITS: 'pianola-turn-limits',
	PIANOLA_ALLOWED: 'pianola-allowed',
	// Computer History
	COMPUTER_HISTORY_SYSTEM: 'computer-history-system',
	COMPUTER_HISTORY_DIGEST_LOCAL: 'computer-history-digest-local',
	// Maestro Cue
	CUE_SYSTEM: 'cue-system',
	// MaestroRun
	MAESTRO_RUN_SYSTEM: 'maestro-run-system',
	// Concerto
	CONCERTO_SYSTEM: 'concerto-system',
	// Group Chat
	GROUP_CHAT_MODERATOR_SYSTEM: 'group-chat-moderator-system',
	GROUP_CHAT_WORKFLOW_PLANNING: 'group-chat-workflow-planning',
	GROUP_CHAT_WORKFLOW_STAGE: 'group-chat-workflow-stage',
	GROUP_CHAT_MODERATOR_SYNTHESIS: 'group-chat-moderator-synthesis',
	GROUP_CHAT_PARTICIPANT: 'group-chat-participant',
	GROUP_CHAT_PARTICIPANT_REQUEST: 'group-chat-participant-request',
	GROUP_CHAT_PARTICIPANT_CONTINUATION: 'group-chat-participant-continuation',
	// Context
	CONTEXT_GROOMING: 'context-grooming',
	CONTEXT_TRANSFER: 'context-transfer',
	CONTEXT_SUMMARIZE: 'context-summarize',
	CROSS_AGENT_CONSULT_PENDING: 'cross-agent-consult-pending',
	CROSS_AGENT_CONSULT_REPLY: 'cross-agent-consult-reply',
	CROSS_AGENT_CONSULT_FIRST: 'cross-agent-consult-first',
	CROSS_AGENT_HANDOFF_PENDING: 'cross-agent-handoff-pending',
	// System
	TAB_NAMING: 'tab-naming',
	TAB_NAMING_LOCAL: 'tab-naming-local',
	GROUP_CHAT_PARTICIPANT_SUMMARY_LOCAL: 'group-chat-participant-summary-local',
	QUICK_CHAT_ROUTE: 'quick-chat-route',
	DIRECTOR_NOTES: 'director-notes',
	DIRECTOR_NOTES_LOCAL: 'director-notes-local',
	ACAPPELLA_ROUTER: 'acappella-router',
	ACAPPELLA_HANDOFF: 'acappella-handoff',
	ACAPPELLA_TRANSLATOR: 'acappella-translator',
	FEEDBACK: 'feedback',
	FEEDBACK_CONVERSATION: 'feedback-conversation',
} as const;

export type PromptId = (typeof PROMPT_IDS)[keyof typeof PROMPT_IDS];

/**
 * Get filename for a prompt ID. Used by CLI loader and prompt-manager.
 */
export function getPromptFilename(id: string): string {
	const def = CORE_PROMPTS.find((p) => p.id === id);
	if (!def) {
		throw new Error(`Unknown prompt ID: ${id}`);
	}
	return def.filename;
}
