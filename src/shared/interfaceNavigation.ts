/**
 * Wire shape for the `navigate_command` message: moving around the interface
 * the way the keyboard does, from outside the renderer.
 *
 * Five verbs, every one a keyboard action a person already has:
 *
 *   - `where`          a read: which agent and tab the window is on, and which
 *                      unread filters are on. Every write below answers with it
 *                      too, so a script (or a voice) can say where it landed.
 *   - `unread`         Next / Previous Unread Tab
 *   - `agent`          Next / Previous Agent (Cmd+] / Cmd+[)
 *   - `tab`            Next / Previous Tab (Cmd+Shift+] / Cmd+Shift+[)
 *   - `unread-filter`  the Left Bar bell (agents), the tab bar filter (tabs), or
 *                      both together, switched on, off, or flipped
 *
 * Two callers share it: `maestro-cli nav` and the A Cappella Operator ("next
 * agent", "show unread only"). Both reach the renderer over the one
 * `remote:navigateCommand` channel and the same functions the shortcuts call,
 * so a voice, a script, and a keystroke cannot walk the Left Bar differently.
 *
 * Lives in `shared/` because all three processes need it: the CLI builds the
 * request, main validates it on the way through, and the renderer answers it.
 */

export const NAVIGATE_COMMAND = 'navigate_command';
export const NAVIGATE_COMMAND_RESULT = 'navigate_command_result';

export const NAVIGATE_ACTIONS = ['where', 'unread', 'agent', 'tab', 'unread-filter'] as const;
export type NavigateAction = (typeof NAVIGATE_ACTIONS)[number];

export type NavigateDirection = 'next' | 'previous';

/** Which unread filter: the Left Bar's agent filter, the tab bar's, or both. */
export const UNREAD_FILTER_SCOPES = ['agents', 'tabs', 'both'] as const;
export type UnreadFilterScope = (typeof UNREAD_FILTER_SCOPES)[number];

export const UNREAD_FILTER_MODES = ['on', 'off', 'toggle'] as const;
export type UnreadFilterMode = (typeof UNREAD_FILTER_MODES)[number];

/** One navigation command, already validated. */
export type NavigateRequest =
	| { action: 'where' }
	| { action: 'unread' | 'agent' | 'tab'; direction: NavigateDirection }
	| { action: 'unread-filter'; scope: UnreadFilterScope; mode: UnreadFilterMode };

/** What kind of tab is in front. */
export type NavigateTabKind = 'ai' | 'terminal' | 'browser' | 'file';

/** Where the window is: the agent in front and the tab in front of it. */
export interface NavigateLocation {
	agentId: string | null;
	agentName: string | null;
	tabId: string | null;
	tabName: string | null;
	tabKind: NavigateTabKind | null;
}

/** The two unread filters. */
export interface UnreadFilterState {
	agents: boolean;
	tabs: boolean;
}

/** What the renderer answers every navigation command with. */
export interface NavigateResult {
	success: boolean;
	error?: string;
	/**
	 * Whether a move moved anything. False for an unread walk with nothing
	 * unread, or a cycle with one agent; always false for `where` and filters.
	 */
	moved?: boolean;
	location?: NavigateLocation;
	filters?: UnreadFilterState;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (values as readonly string[]).includes(value);
}

/**
 * Validate a raw `navigate_command` message. Runs in main, between a CLI that
 * can be any version and a renderer that must never get a half-formed request.
 */
export function parseNavigateRequest(
	message: Record<string, unknown>
): { ok: true; request: NavigateRequest } | { ok: false; error: string } {
	const { action } = message;
	if (!oneOf(NAVIGATE_ACTIONS, action)) {
		return {
			ok: false,
			error: `Invalid or missing navigate action. Must be one of: ${NAVIGATE_ACTIONS.join(', ')}`,
		};
	}
	if (action === 'where') return { ok: true, request: { action } };
	if (action === 'unread-filter') {
		const { scope, mode } = message;
		if (!oneOf(UNREAD_FILTER_SCOPES, scope)) {
			return {
				ok: false,
				error: `Unread filter scope must be one of: ${UNREAD_FILTER_SCOPES.join(', ')}`,
			};
		}
		if (!oneOf(UNREAD_FILTER_MODES, mode)) {
			return {
				ok: false,
				error: `Unread filter mode must be one of: ${UNREAD_FILTER_MODES.join(', ')}`,
			};
		}
		return { ok: true, request: { action, scope, mode } };
	}
	const direction = message.direction ?? 'next';
	if (direction !== 'next' && direction !== 'previous') {
		return { ok: false, error: 'Direction must be next or previous' };
	}
	return { ok: true, request: { action, direction } };
}

function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function normalizeLocation(raw: unknown): NavigateLocation | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	const kind = r.tabKind;
	return {
		agentId: stringOrNull(r.agentId),
		agentName: stringOrNull(r.agentName),
		tabId: stringOrNull(r.tabId),
		tabName: stringOrNull(r.tabName),
		tabKind:
			kind === 'ai' || kind === 'terminal' || kind === 'browser' || kind === 'file' ? kind : null,
	};
}

/**
 * Narrow whatever the renderer sent back. The reply crosses an IPC boundary
 * from a process that can be another build, so a malformed answer becomes a
 * failure rather than a `success: undefined` reported as done.
 */
export function normalizeNavigateResult(raw: unknown): NavigateResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid navigate response' };
	}
	const r = raw as Record<string, unknown>;
	if (r.success !== true) {
		return {
			success: false,
			error: typeof r.error === 'string' ? r.error : 'Navigate command failed',
		};
	}
	const filters =
		r.filters && typeof r.filters === 'object'
			? {
					agents: (r.filters as Record<string, unknown>).agents === true,
					tabs: (r.filters as Record<string, unknown>).tabs === true,
				}
			: undefined;
	const location = normalizeLocation(r.location);
	return {
		success: true,
		moved: r.moved === true,
		...(location ? { location } : {}),
		...(filters ? { filters } : {}),
	};
}

/** "Backend, Auth bug" or "Backend": the agent, then the tab when it has a name. */
export function describeNavigateLocation(location: NavigateLocation | undefined): string {
	if (!location?.agentName) return 'No agent';
	const tab = location.tabName?.trim();
	return tab ? `${location.agentName}, ${tab}` : location.agentName;
}

/** "Unread filter on for agents and tabs" / "Unread filters off". */
export function describeUnreadFilters(filters: UnreadFilterState | undefined): string {
	if (!filters) return 'Unread filters unknown';
	if (filters.agents && filters.tabs) return 'Unread only: agents and tabs';
	if (filters.agents) return 'Unread only: agents';
	if (filters.tabs) return 'Unread only: tabs';
	return 'Unread filters off';
}
