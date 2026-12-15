/**
 * The Operator's executor: where an `OperatorAction` moves the interface.
 *
 * Like the dispatch executor beside it, main has no UI authority here. Every
 * action is handed to the renderer over a channel a point-and-click control (or
 * `maestro-cli`) already reaches, with the very request the CLI sends:
 *
 *   - `go-to`           the dispatch executor itself, run with an empty prompt
 *                       (`createVoiceNavigator`), so it wakes snoozed tabs and
 *                       reopens closed ones exactly as a recall does
 *   - `navigate`        `remote:navigateCommand`, `maestro-cli nav`: the
 *                       keyboard's unread, agent, and tab walks, the unread
 *                       filters, and "where am I"
 *   - `open-surface`    `remote:openModal`, the channel `maestro-cli open` uses
 *   - `open-tab`        a new AI tab through the navigator; a terminal or a
 *                       browser through `open-terminal` / `open-browser`
 *   - `close-tab`       `tab close` for a chat, `close-browser` for a page
 *   - `terminal-input`  `send-terminal`, or `open-terminal` with the command
 *                       when the agent has no terminal yet
 *   - `report-working`  read in main from the same busy rule a send obeys
 *
 * The result carries the one line the Operator says back. Failures the user
 * should hear are `VoiceDispatchError`s, which the session service announces.
 */

import type { BrowserWindow } from 'electron';
import {
	OPERATOR_NO_AGENT,
	OPERATOR_NOTHING_TO_MOVE_TO,
	OPERATOR_NOTHING_UNREAD,
	operatorLandingLine,
	operatorSurfaceLine,
	operatorUnreadFilterLine,
	operatorWorkingLine,
	type OperatorAction,
	type OperatorLanding,
	type OperatorResult,
} from '../../../shared/acappella/operator';
import type { RosterAgent } from '../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import {
	describeNavigateLocation,
	type NavigateLocation,
	type NavigateRequest,
	type NavigateResult,
} from '../../../shared/interfaceNavigation';
import {
	resolveUiSurface,
	surfaceEncoreRefusal,
	type OpenUiSurfaceRequest,
} from '../../../shared/uiSurfaces';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createNavigateRequester } from '../../web-server/callbacks/navigateCallbacks';
import { createRendererBridge } from '../../web-server/callbacks/remoteRequest';
import {
	createTabSurfaceRequests,
	requestCloseAiTab,
	type OpenTabReply,
	type OpenTerminalTabConfig,
	type WriteTerminalTabReply,
} from '../../web-server/callbacks/tabSurfaceRequests';
import {
	VoiceDispatchError,
	type VoiceDispatchResult,
	type VoiceOperatorExecutor,
} from '../voice-session-service';

/** The renderer verbs the Operator needs beyond the dispatch bridge. */
export interface VoiceOperatorBridge {
	/** `remote:navigateCommand` - `maestro-cli nav`. */
	navigate(request: NavigateRequest): Promise<NavigateResult>;
	/** `remote:openModal` - open a surface, already validated. */
	openSurface(request: OpenUiSurfaceRequest): void;
	/** `maestro-cli open-terminal`. */
	openTerminalTab(sessionId: string, config: OpenTerminalTabConfig): Promise<OpenTabReply>;
	/** `maestro-cli open-browser`. */
	openBrowserTab(sessionId: string, url: string): Promise<OpenTabReply>;
	/** `maestro-cli send-terminal`. */
	writeTerminalTab(
		sessionId: string,
		payload: { tabRef?: string; data: string }
	): Promise<WriteTerminalTabReply>;
	/** `maestro-cli tab close`. */
	closeAiTab(sessionId: string, tabId: string): Promise<boolean>;
	/** `maestro-cli close-browser`. */
	closeBrowserTab(tabId: string): Promise<boolean>;
}

/**
 * The real bridge. Every verb acts on one window's Left Bar, tabs and modals,
 * so it goes to the window the voice session belongs to (falling back to the
 * main one), and raises it: a move the user asked for out loud behind another
 * window has, from their side, done nothing.
 */
export function createRendererOperatorBridge(
	getWindow: () => BrowserWindow | null
): VoiceOperatorBridge {
	const raisedWindow = (): BrowserWindow | null => {
		const win = getWindow();
		if (!isWebContentsAvailable(win)) return null;
		if (win.isMinimized()) win.restore();
		win.show();
		return win;
	};
	const bridge = createRendererBridge(raisedWindow, 'ACappella');
	const tabs = createTabSurfaceRequests(bridge);
	const navigate = createNavigateRequester(raisedWindow);

	return {
		navigate,
		openSurface(request) {
			const win = raisedWindow();
			if (!win) throw new VoiceDispatchError('No renderer is available to open a surface');
			win.webContents.send('remote:openModal', request);
		},
		openTerminalTab: (sessionId, config) => tabs.openTerminalTab(sessionId, config),
		openBrowserTab: (sessionId, url) => tabs.openBrowserTab(sessionId, url),
		writeTerminalTab: tabs.writeTerminalTab,
		closeAiTab: (sessionId, tabId) => requestCloseAiTab(bridge, sessionId, tabId),
		closeBrowserTab: tabs.closeBrowserTab,
	};
}

export interface VoiceOperatorExecutorOptions {
	/** `createVoiceNavigator`: the dispatch executor with an empty prompt. */
	navigate: (decision: RouteDecision, roster: RosterAgent[]) => Promise<VoiceDispatchResult>;
	bridge: VoiceOperatorBridge;
	/** The stored Encore flags, so a switched-off surface is refused by name. */
	getEncoreFeatures: () => unknown;
	/** Whether an agent is working right now, by the rule a send obeys. */
	isAgentWorking: (sessionId: string) => boolean;
	/** The address a new browser tab opens (Settings, `browserHomeUrl`). */
	getBrowserHomeUrl: () => string;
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

/** A navigate result that failed becomes the error the user hears. */
function requireNavigated(result: NavigateResult): NavigateResult {
	if (!result.success) throw new VoiceDispatchError(result.error ?? 'Navigation failed');
	return result;
}

/** The landing a navigation answered, when it is on a tab worth announcing. */
function landingAt(location: NavigateLocation | undefined): OperatorLanding | undefined {
	if (!location?.agentId || !location.agentName || !location.tabId) return undefined;
	return {
		agentSessionId: location.agentId,
		agentName: location.agentName,
		tabId: location.tabId,
		...(location.tabName ? { tabName: location.tabName } : {}),
		action: 'focused',
	};
}

export function createVoiceOperatorExecutor(
	options: VoiceOperatorExecutorOptions
): VoiceOperatorExecutor {
	const { bridge } = options;

	/** The agent in front, read from the window rather than the store, which lags. */
	const agentInFront = async (): Promise<NavigateLocation & { agentId: string }> => {
		const where = requireNavigated(await bridge.navigate({ action: 'where' }));
		if (!where.location?.agentId) throw new VoiceDispatchError(OPERATOR_NO_AGENT);
		return where.location as NavigateLocation & { agentId: string };
	};

	const navigate = async (request: NavigateRequest): Promise<OperatorResult> => {
		const result = requireNavigated(await bridge.navigate(request));
		switch (request.action) {
			case 'unread-filter':
				return {
					ok: true,
					spoken: operatorUnreadFilterLine(result.filters ?? { agents: false, tabs: false }),
				};
			case 'where':
				return { ok: true, spoken: `${describeNavigateLocation(result.location)}.` };
			case 'unread':
			case 'agent':
			case 'tab': {
				if (!result.moved) {
					return {
						ok: false,
						spoken:
							request.action === 'unread' ? OPERATOR_NOTHING_UNREAD : OPERATOR_NOTHING_TO_MOVE_TO,
					};
				}
				const landing = landingAt(result.location);
				return {
					ok: true,
					...(landing ? { landing } : {}),
					spoken: `${describeNavigateLocation(result.location)}.`,
				};
			}
		}
	};

	return async (action, { roster }) => {
		switch (action.kind) {
			case 'go-to': {
				const landing = landingFrom(await options.navigate(goToDecision(action), roster));
				return { ok: true, landing, spoken: operatorLandingLine(landing) };
			}

			case 'navigate':
				return navigate(action.request);

			case 'open-surface': {
				const surface = resolveUiSurface(action.surface);
				if (!surface) throw new VoiceDispatchError(`There is nothing called ${action.surface}.`);
				const refusal = surfaceEncoreRefusal(surface, options.getEncoreFeatures());
				// Spoken, so the menu arrow becomes a pause.
				if (refusal) return { ok: false, spoken: refusal.replace(/\s*→\s*/g, ', ') };
				bridge.openSurface({ surface: surface.id });
				return { ok: true, spoken: operatorSurfaceLine(surface.label) };
			}

			case 'open-tab': {
				const front = await agentInFront();
				if (action.tab === 'ai') {
					const landing = landingFrom(
						await options.navigate(
							goToDecision({ kind: 'go-to', sessionId: front.agentId, newTab: true }),
							roster
						)
					);
					return { ok: true, landing, spoken: operatorLandingLine(landing) };
				}
				const opened =
					action.tab === 'terminal'
						? await bridge.openTerminalTab(front.agentId, {})
						: await bridge.openBrowserTab(front.agentId, action.url ?? options.getBrowserHomeUrl());
				if (!opened.success) {
					throw new VoiceDispatchError(`Could not open a ${action.tab} on ${front.agentName}`);
				}
				if (action.tab === 'terminal')
					return { ok: true, spoken: `New terminal on ${front.agentName}.` };
				return {
					ok: true,
					spoken: action.url
						? `Opening ${new URL(action.url).host}.`
						: `New browser on ${front.agentName}.`,
				};
			}

			case 'close-tab': {
				const front = await agentInFront();
				if (!front.tabId) throw new VoiceDispatchError('No tab is open.');
				const label = front.tabName?.trim() || 'the tab';
				if (front.tabKind === 'ai') {
					if (!(await bridge.closeAiTab(front.agentId, front.tabId))) {
						throw new VoiceDispatchError(`Could not close ${label}`);
					}
				} else if (front.tabKind === 'browser') {
					if (!(await bridge.closeBrowserTab(front.tabId))) {
						throw new VoiceDispatchError(`Could not close ${label}`);
					}
				} else {
					return { ok: false, spoken: 'I can close chat and browser tabs only.' };
				}
				return { ok: true, spoken: `Closed ${label}.` };
			}

			case 'terminal-input': {
				const front = await agentInFront();
				const data = action.submit ? `${action.text}\n` : action.text;
				// The terminal in front when there is one, else the agent's own.
				const tabRef = front.tabKind === 'terminal' && front.tabId ? front.tabId : undefined;
				const written = await bridge.writeTerminalTab(front.agentId, {
					...(tabRef ? { tabRef } : {}),
					data,
				});
				const verb = action.submit ? 'Running' : 'Typed';
				if (written.success) {
					return { ok: true, spoken: `${verb} in ${written.tabName ?? 'the terminal'}.` };
				}
				// No terminal yet: open one that starts with the command, as
				// `open-terminal --command` does. Typing without Enter needs a prompt
				// to wait at, so only a run takes this path.
				if (!action.submit)
					throw new VoiceDispatchError(written.error ?? 'No terminal to type into');
				const opened = await bridge.openTerminalTab(front.agentId, { command: action.text });
				if (!opened.success) {
					throw new VoiceDispatchError(written.error ?? 'Could not open a terminal');
				}
				return { ok: true, spoken: `Running in a new terminal on ${front.agentName}.` };
			}

			case 'report-working': {
				const names = roster
					.filter((agent) => options.isAgentWorking(agent.sessionId))
					.map((agent) => agent.name);
				return { ok: true, spoken: operatorWorkingLine(names) };
			}
		}
	};
}
