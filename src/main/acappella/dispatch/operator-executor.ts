/**
 * The Operator's executor: where an `OperatorAction` moves the interface.
 *
 * Like the dispatch executor beside it, main has no UI authority here. Every
 * action is handed to the renderer over a channel a point-and-click control (or
 * `maestro-cli`) already reaches:
 *
 *   - `go-to`        the dispatch executor itself, run with an empty prompt
 *                    (`createVoiceNavigator`), so it wakes snoozed tabs and
 *                    reopens closed ones exactly as a recall does
 *   - `unread`       `remote:goToUnread`, the Next / Previous Unread shortcut
 *   - `open-surface` `remote:openModal`, the channel `maestro-cli open` uses
 *
 * The result carries the one line the Operator says back. Failures the user
 * should hear are `VoiceDispatchError`s, which the session service announces.
 */

import type { BrowserWindow } from 'electron';
import {
	OPERATOR_NOTHING_UNREAD,
	operatorLandingLine,
	operatorSurfaceLine,
	type OperatorAction,
	type OperatorLanding,
	type OperatorUnreadDirection,
} from '../../../shared/acappella/operator';
import type { RosterAgent } from '../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import {
	resolveUiSurface,
	surfaceEncoreRefusal,
	type OpenUiSurfaceRequest,
} from '../../../shared/uiSurfaces';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { requestFromRenderer } from '../../web-server/callbacks/remoteRequest';
import {
	VoiceDispatchError,
	type VoiceDispatchResult,
	type VoiceOperatorExecutor,
} from '../voice-session-service';

/** A renderer round trip; matches the tab channels' 5 seconds. */
const UNREAD_TIMEOUT_MS = 5000;

/** What the renderer's Next Unread did. */
export interface UnreadJumpResult {
	jumped: boolean;
	agentSessionId?: string;
	tabId?: string;
}

/** The renderer verbs the Operator needs beyond the dispatch bridge. */
export interface VoiceOperatorBridge {
	/** `remote:goToUnread` - the Next / Previous Unread Tab shortcut. */
	goToUnread(direction: OperatorUnreadDirection): Promise<UnreadJumpResult>;
	/** `remote:openModal` - open a surface, already validated. */
	openSurface(request: OpenUiSurfaceRequest): void;
}

function parseUnreadJumpResult(raw: unknown): UnreadJumpResult {
	if (typeof raw !== 'object' || raw === null) return { jumped: false };
	const result = raw as Record<string, unknown>;
	return {
		jumped: result.jumped === true,
		agentSessionId: typeof result.agentSessionId === 'string' ? result.agentSessionId : undefined,
		tabId: typeof result.tabId === 'string' ? result.tabId : undefined,
	};
}

/**
 * The real bridge. Both verbs act on one window's Left Bar and modals, so they
 * go to the window the voice session belongs to (falling back to the main one),
 * and raise it: a move the user asked for out loud behind another window has,
 * from their side, done nothing.
 */
export function createRendererOperatorBridge(
	getWindow: () => BrowserWindow | null
): VoiceOperatorBridge {
	const requireWindow = (operation: string): BrowserWindow => {
		const win = getWindow();
		if (!isWebContentsAvailable(win)) {
			throw new VoiceDispatchError(`No renderer is available to ${operation}`);
		}
		if (win.isMinimized()) win.restore();
		win.show();
		return win;
	};

	return {
		goToUnread(direction) {
			return requestFromRenderer<UnreadJumpResult>(
				requireWindow('go to an unread tab'),
				'remote:goToUnread',
				{
					fallback: { jumped: false },
					timeoutMs: UNREAD_TIMEOUT_MS,
					parse: parseUnreadJumpResult,
					args: [direction],
				}
			);
		},
		openSurface(request) {
			requireWindow('open a surface').webContents.send('remote:openModal', request);
		},
	};
}

export interface VoiceOperatorExecutorOptions {
	/** `createVoiceNavigator`: the dispatch executor with an empty prompt. */
	navigate: (decision: RouteDecision, roster: RosterAgent[]) => Promise<VoiceDispatchResult>;
	bridge: VoiceOperatorBridge;
	/** The stored Encore flags, so a switched-off surface is refused by name. */
	getEncoreFeatures: () => unknown;
}

function landingFrom(result: VoiceDispatchResult): OperatorLanding {
	return {
		agentSessionId: result.agentSessionId,
		agentName: result.agentName,
		tabId: result.tabId,
		...(result.tabName ? { tabName: result.tabName } : {}),
		action: result.action,
	};
}

/** The route decision a `go-to` is, for the navigator. */
function goToDecision(action: Extract<OperatorAction, { kind: 'go-to' }>): RouteDecision {
	const target = { sessionId: action.sessionId };
	if (action.newTab) {
		return {
			target,
			tabAction: 'new',
			...(action.tabName ? { tabName: action.tabName } : {}),
			prompt: '',
			confidence: 1,
		};
	}
	if (action.tabId) {
		return { target, tabAction: 'recall', tabId: action.tabId, prompt: '', confidence: 1 };
	}
	return { target, tabAction: 'current', prompt: '', confidence: 1 };
}

export function createVoiceOperatorExecutor(
	options: VoiceOperatorExecutorOptions
): VoiceOperatorExecutor {
	return async (action, { roster }) => {
		switch (action.kind) {
			case 'go-to': {
				const landing = landingFrom(await options.navigate(goToDecision(action), roster));
				return { ok: true, landing, spoken: operatorLandingLine(landing) };
			}

			case 'unread': {
				const jump = await options.bridge.goToUnread(action.direction);
				if (!jump.jumped || !jump.agentSessionId) {
					return { ok: false, spoken: OPERATOR_NOTHING_UNREAD };
				}
				const agent = roster.find((candidate) => candidate.sessionId === jump.agentSessionId);
				if (!agent || !jump.tabId) {
					return { ok: true, spoken: agent ? `${agent.name}.` : 'Done.' };
				}
				const tabName = agent.tabs.find((tab) => tab.id === jump.tabId)?.name ?? undefined;
				const landing: OperatorLanding = {
					agentSessionId: agent.sessionId,
					agentName: agent.name,
					tabId: jump.tabId,
					...(tabName ? { tabName } : {}),
					action: 'focused',
				};
				return { ok: true, landing, spoken: operatorLandingLine(landing) };
			}

			case 'open-surface': {
				const surface = resolveUiSurface(action.surface);
				if (!surface) throw new VoiceDispatchError(`There is nothing called ${action.surface}.`);
				const refusal = surfaceEncoreRefusal(surface, options.getEncoreFeatures());
				// Spoken, so the menu arrow becomes a pause.
				if (refusal) return { ok: false, spoken: refusal.replace(/\s*→\s*/g, ', ') };
				options.bridge.openSurface({ surface: surface.id });
				return { ok: true, spoken: operatorSurfaceLine(surface.label) };
			}
		}
	};
}
