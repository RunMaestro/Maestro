import { fuzzyMatchWithScore } from '../../../../shared/fuzzyMatch';
import {
	AGENT_BUCKET_ORDER,
	getAgentBucket,
	type QuickAction,
	type QuickActionMode,
} from '../types';

// Strip leading emojis (and the whitespace/zero-width joiners that follow them)
// so a name like "Atlas" with a leading emoji sorts under "A".
export function alphabetizeKey(label: string): string {
	const stripped = label.replace(
		/^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|[\u{FE00}-\u{FE0F}\u{200D}\s])+/u,
		''
	);
	return (stripped || label).toLocaleLowerCase();
}

const RECENT_THREADS = 5;
/** What an opened palette is most often for, in the order offered. */
const LIKELY_ACTIONS = ['newThread', 'recall', 'gitDiff', 'newTerminalTab', 'settings', 'new'];

const DESTRUCTIVE_ACTIONS = new Set([
	'kill',
	'clearAllBookmarks',
	'clear-all-notifications',
	'clearTerminal',
	'closeAllTabs',
	'closeCurrentTab',
	'closeGroupChat',
	'closeOtherTabs',
	'closeTabGroup',
	'closeTabsLeft',
	'closeTabsRight',
	'deleteGroupChat',
	'deletePreviewedFile',
	'resetAutoRunTasks',
]);

/** Closes, clears or deletes something. */
export function isDestructiveAction(action: QuickAction | undefined): boolean {
	return action !== undefined && DESTRUCTIVE_ACTIONS.has(action.id);
}

interface ScoredAction {
	action: QuickAction;
	/** The label contains the query as typed, not just its letters in order. */
	inLabel: boolean;
	score: number;
}

function scoreAction(action: QuickAction, query: string): ScoredAction | null {
	const label = fuzzyMatchWithScore(action.label, query);
	const subtext = fuzzyMatchWithScore(action.subtext ?? '', query);
	// Keywords are opt-in and almost nothing declares them, so this is a second
	// chance for the handful of commands whose name is not the word a user would
	// search for - not a broadening of the match rule.
	const inKeywords = !!action.keywords?.some((keyword) =>
		keyword.toLowerCase().includes(query.toLowerCase())
	);
	if (!label.matches && !subtext.matches && !inKeywords) return null;
	return {
		action,
		inLabel: action.label.toLowerCase().includes(query.toLowerCase()),
		score: Math.max(label.score, subtext.score),
	};
}

/**
 * Filter by a fuzzy match on label and subtext, or a keyword, best match first. An empty query
 * scores every action the same, so the order is then alphabetical.
 */
export function filterAndSortQuickActions(
	actions: QuickAction[],
	search: string,
	mode: QuickActionMode,
	studio = false
): QuickAction[] {
	const query = search.trim();
	const showDebugCommands = query.toLowerCase().includes('debug');

	let scored = actions
		.filter((a) => showDebugCommands || !a.label.toLowerCase().startsWith('debug:'))
		.map((a) => scoreAction(a, query))
		.filter((s): s is ScoredAction => s !== null);

	// Buckets outrank the score in agents mode, so a loose match on a live agent
	// would sit above the idle agent whose name was typed, and Enter would jump to
	// the wrong one. Loose matches only fill in when no name contains the query.
	if (mode === 'agents' && scored.some((s) => s.inLabel)) {
		scored = scored.filter((s) => s.inLabel);
	}

	// Rows for one agent name rank together, so the bookmark decides between them
	// and not which of their labels is shorter.
	const nameScores = new Map<string, number>();
	for (const { action, score } of scored) {
		if (action.agentSortKey === undefined) continue;
		nameScores.set(action.agentSortKey, Math.max(score, nameScores.get(action.agentSortKey) ?? 0));
	}
	const rankOf = ({ action, score }: ScoredAction) =>
		action.agentSortKey === undefined ? score : (nameScores.get(action.agentSortKey) ?? score);

	// Studio, nothing typed: the threads last worked in, then what people usually
	// come for, then the rest, with anything that closes or deletes at the end.
	// Once something is typed, a thread it names comes before the commands.
	const recentThreads = new Set(
		studio && mode === 'main'
			? actions
					.filter((a) => a.recentAt !== undefined)
					.sort((a, b) => b.recentAt! - a.recentAt!)
					.slice(0, RECENT_THREADS)
					.map((a) => a.id)
			: []
	);
	const placeOf = (action: QuickAction) => {
		if (query) return action.recentAt !== undefined ? 0 : isDestructiveAction(action) ? 2 : 1;
		if (recentThreads.has(action.id)) return 0;
		if (isDestructiveAction(action)) return 4;
		const likely = LIKELY_ACTIONS.indexOf(action.id);
		if (likely >= 0) return 1 + likely / LIKELY_ACTIONS.length;
		return action.recentAt !== undefined ? 2 : 3;
	};
	/** The heading for each place above, so threads and commands never run together. */
	const sectionOf = ({ action, inLabel }: ScoredAction) => {
		if (query && !inLabel) return 'Other matches';
		const place = placeOf(action);
		if (query) return place === 0 ? 'Threads and agents' : 'Commands';
		if (place === 0) return 'Recent';
		if (place < 2) return 'Suggested';
		return place === 2 ? 'More threads and agents' : 'All commands';
	};

	return scored
		.sort((left, right) => {
			const a = left.action;
			const b = right.action;
			// Buckets outrank everything in agents mode: the list is drawn under
			// one header per bucket, so a row sorted out of its tier renders under
			// the wrong header. The sort key is the agent's NAME, which two agents
			// can share, so the bookmark tie-break below must not cross a bucket.
			if (mode === 'agents') {
				const aBucket = AGENT_BUCKET_ORDER.indexOf(getAgentBucket(a));
				const bBucket = AGENT_BUCKET_ORDER.indexOf(getAgentBucket(b));
				if (aBucket !== bBucket) return aBucket - bBucket;
			}
			if (left.inLabel !== right.inLabel) return left.inLabel ? -1 : 1;
			if (studio && mode === 'main') {
				// Loose matches share one section, so there the score alone decides.
				const byPlace = query && !left.inLabel ? 0 : placeOf(a) - placeOf(b);
				if (byPlace !== 0) return byPlace;
				if (!query) {
					const byTime = (b.recentAt ?? 0) - (a.recentAt ?? 0);
					if (byTime !== 0) return byTime;
				}
			}
			const byScore = rankOf(right) - rankOf(left);
			if (byScore !== 0) return byScore;
			const sameAgent =
				a.agentSortKey !== undefined &&
				b.agentSortKey !== undefined &&
				a.agentSortKey === b.agentSortKey;
			if (sameAgent && !!a.bookmarked !== !!b.bookmarked) {
				return a.bookmarked ? -1 : 1;
			}
			if (mode === 'agents') {
				return alphabetizeKey(a.label).localeCompare(alphabetizeKey(b.label));
			}
			return a.label.localeCompare(b.label);
		})
		.map((s) => (studio && mode === 'main' ? { ...s.action, section: sectionOf(s) } : s.action));
}

/**
 * Bucket headers only earn their pixels when the list actually spans more than
 * one bucket - a list of nothing but idle agents needs no "IDLE" label.
 */
export function shouldShowAgentBucketHeaders(
	actions: QuickAction[],
	mode: QuickActionMode
): boolean {
	if (mode !== 'agents') return false;
	const buckets = new Set(actions.map(getAgentBucket));
	return buckets.size > 1;
}

/** Id of the trailing "Search for ..." row, so selection logic can recognise it. */
export const SEARCH_FOR_QUERY_ACTION_ID = 'search-for-query';

/**
 * Append a "Search for "<typed text>"" row to the main palette while the user
 * types, so a query with no matching action (or one the user meant as a
 * search) is one Enter away from Search across every agent's conversations.
 * It is the LAST row, after every action that matched, and it replaces the
 * "No actions found" dead end when nothing matched. Main mode only: the agent
 * switcher and Move to Group lists filter names, not text.
 */
export function withSearchForQueryAction(
	filtered: QuickAction[],
	search: string,
	mode: QuickActionMode,
	openSearch: (query: string) => void,
	studio = false
): QuickAction[] {
	const query = search.trim();
	if (mode !== 'main' || !query) return filtered;
	return [
		...filtered,
		{
			id: SEARCH_FOR_QUERY_ACTION_ID,
			label: `Search for "${query}"`,
			subtext: studio ? 'Search every thread and agent' : "Search every agent's conversations",
			...(studio ? { section: 'Messages' } : {}),
			action: () => openSearch(query),
		},
	];
}
