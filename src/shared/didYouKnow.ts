/**
 * Shared data model for Did You Know? discovery tips.
 *
 * Tip ids are permanent: renaming one re-shows a tip everyone already dismissed.
 * The pinned list is a deliberate editorial choice, not an accident of array order.
 */
import { DURATION_MS } from './duration';
import type { UiSurfaceEncoreFlag } from './uiSurfaces';
import { shuffleWithSeed } from './shuffle';

export interface DidYouKnowTip {
	/** Stable kebab-case id persisted in the seen list. Never rename once shipped. */
	id: string;
	/** Feature name as spelled in the app. */
	title: string;
	/** One-sentence hook that works even if nothing else is read. */
	headline: string;
	/** One or two short sentences of plain text, without markdown. Read more holds the rest. */
	summary: string;
	/**
	 * A request the user can type or say to their agent to do this for them,
	 * without quotes. Every tip has one: the gallery's point is that the agent
	 * can drive Maestro. Only for actions an agent can really take (maestro-cli).
	 */
	ask: string;
	/** Label above the ask line, when the default would repeat the tip itself. */
	askCaption?: string;
	/** lucide-react export name, the icon plate shown until the tip's painting ships. */
	icon: string;
	/** Live element CSS selector, reusing data-tour attributes when a static image is less helpful. */
	spotlightSelector?: string;
	/** Key in DEFAULT_SHORTCUTS / TAB_SHORTCUTS / FIXED_SHORTCUTS for the keystroke chip. */
	shortcutId?: string;
	/** Page under docs/ without .md, opened by the in-app Read more action. */
	docsSlug?: string;
	/** The Encore Feature the tip belongs to; the placard flags it while it is off. */
	encore?: UiSurfaceEncoreFlag;
}

export const DID_YOU_KNOW_TIPS: readonly DidYouKnowTip[] = [
	{
		id: 'just-ask-your-agent',
		title: 'Just Ask Your Agent',
		headline: 'You never have to find the button.',
		summary:
			'Your agent drives all of Maestro for you: Cue pipelines, Auto Runs, snoozed tabs, other agents. Say what you want, typed or spoken.',
		ask: "Every weekday at 9am, have the Docs agent summarize yesterday's commits",
		askCaption: 'Try saying',
		icon: 'MessagesSquare',
		docsSlug: 'cli',
	},
	{
		id: 'maestro-cue',
		title: 'Maestro Cue',
		headline: 'Your agents can start their own work.',
		summary:
			'Cue sends a prompt when a file changes, a schedule fires, a pull request opens, or another agent finishes.',
		ask: 'When a pull request opens here, have the Review agent check it',
		icon: 'Zap',
		shortcutId: 'openCue',
		docsSlug: 'maestro-cue',
		encore: 'maestroCue',
	},
	{
		id: 'auto-run',
		title: 'Auto Run',
		headline: 'Hand an agent a checklist and walk away.',
		summary:
			'Auto Run works through a Markdown checklist one task at a time, or chases a goal until it is met.',
		ask: 'Run the release checklist in Auto Run and stop if a test fails',
		icon: 'Play',
		docsSlug: 'autorun-playbooks',
	},
	{
		id: 'cross-agent-mentions',
		title: 'Cross-Agent Mentions',
		headline: 'Ask another agent a question without leaving this one.',
		summary:
			'Type @ and pick an agent. Its answer lands inline, and it sees your conversation as context.',
		ask: 'Ask the Backend agent how token refresh works, then fix this bug',
		icon: 'AtSign',
		docsSlug: 'cross-agent-mentions',
		spotlightSelector: '[data-tour="input-area"]',
	},
	{
		id: 'group-chat',
		title: 'Group Chat',
		headline: 'Let a moderator agent run the meeting.',
		summary:
			'A moderator routes your question between agents, pushes back on thin answers, and hands you one synthesis.',
		ask: 'Start a group chat with Frontend and Backend about the login bug',
		icon: 'MessagesSquare',
		docsSlug: 'group-chat',
	},
	{
		id: 'remote-agents',
		title: 'Remote Agents',
		headline: 'An agent does not have to run on this machine.',
		summary:
			'Point an agent at an SSH host. Its process, shell, and files live there, and the conversation stays here.',
		ask: 'Create an agent on my build server in ~/src/app',
		icon: 'Server',
		docsSlug: 'ssh-remote-execution',
	},
	{
		id: 'remote-control',
		title: 'Remote Control',
		headline: 'You can take Maestro with you.',
		summary:
			'Click the radio icon at the top of the Left Bar and turn on the web interface to open Maestro in any browser. Scan the QR code for your phone, or use the link on a laptop or tablet.',
		ask: 'Turn on Live mode so I can check in from my phone',
		icon: 'TowerControl',
		docsSlug: 'remote-control',
		spotlightSelector: '[data-tour="remote-control"]',
	},
	{
		id: 'search-past-work',
		title: 'Search Past Work',
		headline: 'Find the thing you did last month.',
		summary:
			'History keeps every turn, Auto Run task, and Cue run. Your agent can search it across all your agents, even by meaning.',
		ask: 'Find where we decided how to handle rate limits',
		icon: 'Search',
		shortcutId: 'goToHistory',
		docsSlug: 'history',
	},
	{
		id: 'scheduled-tasks',
		title: 'Scheduled Tasks',
		headline: 'Tell an agent to come back to something later.',
		summary:
			'Run a prompt once at a set time or on repeat: in 20 minutes, every weekday at 9am, or every half hour.',
		ask: 'In 20 minutes, check whether the deploy finished',
		icon: 'AlarmClock',
		shortcutId: 'openCue',
		docsSlug: 'maestro-cue',
		encore: 'maestroCue',
	},
	{
		id: 'new-agents',
		title: 'New Agents',
		headline: 'An agent for every project, set up for you.',
		summary:
			'Pick a provider, a folder, and a group. Each agent keeps its own tabs, history, and settings, here or over SSH.',
		ask: 'Create a Codex agent for ~/Projects/site in the Web group',
		icon: 'UserPlus',
		shortcutId: 'newInstance',
		docsSlug: 'getting-started',
	},
	{
		id: 'git-worktrees',
		title: 'Git Worktrees',
		headline: 'Give every agent its own branch and its own checkout.',
		summary:
			'Each worktree agent works in an isolated checkout, so two agents can change one repository at once.',
		ask: 'Make a worktree for the billing fix and start a new agent in it',
		icon: 'GitBranch',
		docsSlug: 'git-worktrees',
	},
	{
		id: 'command-modes',
		title: 'Command Mode',
		headline: 'The composer is a shell too.',
		summary:
			'Type ! in an empty composer to run a shell command. Type ! again to describe the command you want instead.',
		ask: 'Open a terminal tab here and start the dev server',
		icon: 'ChevronRightSquare',
		docsSlug: 'general-usage',
		spotlightSelector: '[data-tour="input-area"]',
	},
	{
		id: 'execution-queue',
		title: 'Execution Queue',
		headline: 'Do not wait for the agent to finish before you type.',
		summary:
			'Send while an agent is busy and your message waits its turn. Reorder, hold, or edit it in the queue.',
		ask: 'Queue the docs update to run after this turn',
		icon: 'ListOrdered',
		shortcutId: 'executionQueue',
	},
	{
		id: 'context-transfer',
		title: 'Context Transfer',
		headline: 'Move a conversation to a different agent, or a different provider.',
		summary:
			'Send the whole conversation to another agent or model and pick up where you left off.',
		ask: 'Send this conversation to the Codex agent so I can keep going there',
		icon: 'ArrowRightLeft',
		docsSlug: 'context-management',
	},
	{
		id: 'director-notes',
		title: "Director's Notes",
		headline: 'Ask what the whole fleet did while you were away.',
		summary:
			'One narrative across all your agents: what shipped, what stalled, and what needs you.',
		ask: 'What did my agents get done since yesterday?',
		icon: 'ClipboardEdit',
		shortcutId: 'directorNotes',
		docsSlug: 'director-notes',
		encore: 'directorNotes',
	},
	{
		id: 'usage-dashboard',
		title: 'Usage Dashboard',
		headline: 'See exactly where your tokens went.',
		summary:
			'Tokens, cost, and activity by agent, day, and provider account, plus the shortcuts you never use.',
		ask: 'How much did I spend on tokens this week, by agent?',
		icon: 'BarChart3',
		shortcutId: 'usageDashboard',
		docsSlug: 'usage-dashboard',
		encore: 'usageStats',
	},
	{
		id: 'symphony',
		title: 'Maestro Symphony',
		headline: 'Your spare tokens can ship open source.',
		summary:
			"Pick an open-source project's playbook and let your agent work it. Your first commit opens a draft pull request.",
		ask: 'Open Maestro Symphony so I can pick a project to help',
		icon: 'Music',
		shortcutId: 'openSymphony',
		docsSlug: 'symphony',
		encore: 'symphony',
	},
	{
		id: 'document-graph',
		title: 'Document Graph',
		headline: 'Your markdown is a graph, not a folder.',
		summary:
			"See how your markdown files link to each other: one file's neighbourhood or a whole folder.",
		ask: 'Show me the document graph of the docs folder',
		icon: 'Workflow',
		docsSlug: 'document-graph',
	},
	{
		id: 'snooze-tabs',
		title: 'Snoozed Tabs',
		headline: 'Hide a tab until it is worth looking at again.',
		summary: 'A snoozed tab leaves the tab strip and comes back when you said, transcript intact.',
		ask: 'Snooze this tab until Monday morning',
		icon: 'Clock',
		shortcutId: 'snoozeTab',
		spotlightSelector: '[data-tour="tab-bar"]',
	},
	{
		id: 'image-annotator',
		title: 'Image Annotator',
		headline: 'Paste a screenshot, circle the bug, send it.',
		summary:
			'Hover a pasted image and click the pencil to draw arrows, boxes, and notes before you send it.',
		ask: 'Save the screenshot I just pasted to docs/images/login-bug.png',
		icon: 'Highlighter',
		docsSlug: 'image-annotator',
		shortcutId: 'editClipboardImage',
	},
	{
		id: 'playbook-exchange',
		title: 'Playbook Exchange',
		headline: 'Someone already wrote the playbook you were about to write.',
		summary: 'Browse community Auto Run playbooks, preview them, and import one into your folder.',
		ask: 'Find a security audit playbook in the Playbook Exchange and import it',
		icon: 'Store',
		docsSlug: 'playbook-exchange',
	},
	{
		id: 'agent-resilience',
		title: 'Agent Resilience',
		headline: 'A rate limit does not have to cost you the run.',
		summary:
			'On an overload or quota error, Maestro resends the prompt for you, and Auto Runs wait out the outage.',
		ask: 'Stop retrying on the Backend agent and show me the error',
		icon: 'ShieldCheck',
		docsSlug: 'agent-resilience',
	},
	{
		id: 'keyboard-first',
		title: 'Everything Has a Key',
		headline: 'Maestro is meant to be driven without the mouse.',
		summary:
			'Find any action by name in the Command Palette, and rebind the shortcuts you use most.',
		ask: 'Show me the shortcuts I never use',
		icon: 'Keyboard',
		shortcutId: 'help',
		docsSlug: 'keyboard-shortcuts',
	},
	{
		id: 'media-player',
		title: 'Media Player',
		headline: 'Maestro plays your audio and video, with a queue.',
		summary:
			'Open an audio or video file for a floating player with a play queue and a remembered position.',
		ask: 'Queue up every MP3 in ~/Music/focus and start playing',
		icon: 'Headphones',
		docsSlug: 'media-player',
		shortcutId: 'openMediaPlayer',
	},
];

export const PINNED_TIP_IDS: readonly string[] = [
	'just-ask-your-agent',
	'maestro-cue',
	'auto-run',
	'cross-agent-mentions',
	'group-chat',
	'remote-agents',
	'remote-control',
];

/** Lifetime hands-on time a user needs before tips open by themselves at launch. */
export const LAUNCH_TIP_MIN_HANDS_ON_MS = DURATION_MS.hour;

/**
 * Whether a launch may open a tip by itself. Onboarding goes first, so a new
 * user sees none until they have an agent and have really used Maestro. Opening
 * a tip by hand never asks this.
 */
export function isLaunchTipEligible({
	agentCount,
	handsOnTimeMs,
}: {
	agentCount: number;
	handsOnTimeMs: number;
}): boolean {
	return agentCount > 0 && handsOnTimeMs >= LAUNCH_TIP_MIN_HANDS_ON_MS;
}

/** Keep the editorial pins first, then shuffle the remaining tips reproducibly. */
export function buildTipOrder(
	seed: number,
	tips: readonly DidYouKnowTip[] = DID_YOU_KNOW_TIPS
): DidYouKnowTip[] {
	const pinned = PINNED_TIP_IDS.flatMap((id) => {
		const tip = getTipById(id, tips);
		return tip ? [tip] : [];
	});
	const rest = tips.filter((tip) => !PINNED_TIP_IDS.includes(tip.id));
	return [...pinned, ...shuffleWithSeed(rest, seed)];
}

/** Prefer the first unseen tip; after a full rotation, continue after the last tip. */
export function pickNextTip(
	order: readonly DidYouKnowTip[],
	seenIds: readonly string[],
	afterId?: string
): DidYouKnowTip | null {
	if (order.length === 0) return null;
	const seen = new Set(seenIds);
	const unseen = order.find((tip) => !seen.has(tip.id));
	if (unseen) return unseen;
	const afterIndex = order.findIndex((tip) => tip.id === afterId);
	return order[(afterIndex + 1) % order.length];
}

/** Pick uniformly from unseen tips, or all tips when none remain unseen. */
export function pickRandomTip(
	order: readonly DidYouKnowTip[],
	seenIds: readonly string[],
	random: () => number = Math.random
): DidYouKnowTip | null {
	if (order.length === 0) return null;
	const seen = new Set(seenIds);
	const unseen = order.filter((tip) => !seen.has(tip.id));
	const candidates = unseen.length > 0 ? unseen : order;
	return candidates[Math.floor(random() * candidates.length)];
}

/** Resolve a permanent tip id in the registry or an explicitly supplied catalog. */
export function getTipById(
	id: string,
	tips: readonly DidYouKnowTip[] = DID_YOU_KNOW_TIPS
): DidYouKnowTip | undefined {
	return tips.find((tip) => tip.id === id);
}

/** Add one observation without replacing another window's history. */
export function markTipSeen(seenIds: string[], id: string): string[] {
	if (!getTipById(id)) return seenIds;
	if (!seenIds.includes(id)) return [...seenIds, id];
	if (seenIds.at(-1) !== id && DID_YOU_KNOW_TIPS.every((tip) => seenIds.includes(tip.id))) {
		return [...seenIds.filter((seenId) => seenId !== id), id];
	}
	return seenIds;
}
