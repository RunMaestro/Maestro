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
 *   - `panel`           `maestro-cli nav panel`: the Left Bar and the Right Bar
 *   - `run-command`     `maestro-cli nav run`: one command palette row, by id
 *   - `open-file`       `maestro-cli nav file`: Fuzzy File Search's first hit
 *   - `browse`          `maestro-cli nav browse`: the browser tab in front
 *   - `dismiss`         `maestro-cli nav dismiss`: Escape on the modal on top
 *   - `press`           `maestro-cli nav press`: what is on screen, by name. A
 *                       button that needs a yes comes back as a question
 *   - `composer-input`  `maestro-cli nav type`: the box that has focus, or the
 *                       composer of the tab in front
 *   - `open-tab`        a new AI tab through the navigator; a terminal or a
 *                       browser through `open-terminal` / `open-browser`
 *   - `close-tab`       `tab close` for a chat, `close-browser` for a page
 *   - `terminal-input`  `send-terminal`, or `open-terminal` (with the command
 *                       for a run) when the agent has no terminal yet
 *   - `report-working`  read in main from the same busy rule a send obeys
 *   - `answer`          `maestro-cli nav overview`: a question about Maestro
 *                       ("how many unread tabs do I have"), answered out loud
 *   - `ask-agents`      `maestro-cli dispatch --new-tab --background`, once per
 *                       agent, after a yes to a question that names them
 *
 * The result carries the one line the Operator says back. Failures the user
 * should hear are `VoiceDispatchError`s, which the session service announces.
 *
 * An action whose result is on screen the moment it lands (a panel, a modal, a
 * palette command, a file, a page) is QUIET: its line is flashed on screen and
 * not spoken, so the floor is back before a voice could have said "Opening
 * Settings". Speech is kept for what the screen does not show: where a walk
 * landed, who is working, that there is nothing unread, and every failure.
 */

import type { BrowserWindow } from 'electron';
import {
	OPERATOR_GROUP_CHAT_IN_FRONT,
	OPERATOR_NO_AGENT,
	OPERATOR_NOTHING_TO_CLOSE,
	OPERATOR_NOTHING_TO_MOVE_TO,
	OPERATOR_NOTHING_UNREAD,
	operatorLandingLine,
	operatorUnreadFilterLine,
	operatorWorkingLine,
	type OperatorAction,
	type OperatorLanding,
	type OperatorResult,
	type OperatorTerminalTarget,
} from '../../../shared/acappella/operator';
import type { RosterAgent } from '../../../shared/acappella/protocol';
import {
	briefFleetRequest,
	fleetResultLine,
	type FleetDelivery,
} from '../../../shared/acappella/fleet-request';
import { answerWorkspaceQuestion } from '../../../shared/acappella/workspace-questions';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import {
	describeDismissed,
	describeLanding,
	describeNavigateLocation,
	describePanelChange,
	describeErased,
	describeTyped,
	type NavigateLocation,
	type NavigateRequest,
	type NavigateResult,
	type PaletteCommandInfo,
} from '../../../shared/interfaceNavigation';
import { describePress, describeScroll } from '../../../shared/interfaceGestures';
import { describeModal } from '../../../shared/modalReport';
import type { OpenModalNames } from '../operator-line';
import {
	resolveUiSurface,
	surfaceEncoreRefusal,
	type OpenUiSurfaceRequest,
} from '../../../shared/uiSurfaces';
import type { WorkspaceOverview } from '../../../shared/workspaceOverview';
import { mapWithConcurrency } from '../../utils/concurrency';
import { logger } from '../../utils/logger';
import { requestNewAITabWithPrompt } from '../../utils/new-ai-tab-request';
import { isWebContentsAvailable } from '../../utils/safe-send';
import type { NewAITabWithPromptResult } from '../../web-server/types';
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
	/** `maestro-cli nav overview`. A read, so it raises no window. Null when none can answer. */
	readOverview(): Promise<WorkspaceOverview | null>;
	/** `remote:openModal` - open a surface, already validated. */
	openSurface(request: OpenUiSurfaceRequest): void;
	/** `remote:notifyCenterFlash` - the on-screen acknowledgement of a quiet action. */
	flash(message: string): void;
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
	/** `maestro-cli dispatch --new-tab --background`. Raises no window and moves no view. */
	askInBackground(sessionId: string, prompt: string): Promise<NewAITabWithPromptResult>;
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
		readOverview: createOverviewReader(getWindow),
		openSurface(request) {
			const win = raisedWindow();
			if (!win) throw new VoiceDispatchError('No renderer is available to open a surface');
			win.webContents.send('remote:openModal', request);
		},
		flash(message) {
			// Best effort, and never raising: the action already happened, and an
			// acknowledgement is not worth a window the user did not ask to see.
			const win = getWindow();
			if (!isWebContentsAvailable(win)) return;
			win.webContents.send('remote:notifyCenterFlash', {
				message,
				color: 'theme',
				duration: QUIET_FLASH_MS,
			});
		},
		openTerminalTab: (sessionId, config) => tabs.openTerminalTab(sessionId, config),
		openBrowserTab: (sessionId, url) => tabs.openBrowserTab(sessionId, url),
		writeTerminalTab: tabs.writeTerminalTab,
		closeAiTab: (sessionId, tabId) => requestCloseAiTab(bridge, sessionId, tabId),
		closeBrowserTab: tabs.closeBrowserTab,
		askInBackground: (sessionId, prompt) =>
			requestNewAITabWithPrompt(getWindow, sessionId, prompt, true),
	};
}

/** How long a quiet action's acknowledgement stays on screen. */
const QUIET_FLASH_MS = 1100;

/** How many agents are handed a request at once: each one is a tab the window builds. */
const FLEET_SENDS_AT_ONCE = 4;

/**
 * Reads the command palette's rows for the Operator's planner, over the same
 * `maestro-cli nav commands` request. Unlike the bridge above it never raises
 * the window: this is a read behind the open floor, not a move the user asked
 * to see. Null when the window cannot answer.
 */
export function createPaletteCommandReader(
	getWindow: () => BrowserWindow | null
): () => Promise<PaletteCommandInfo[] | null> {
	const navigate = createNavigateRequester(getWindow);
	return async () => {
		const result = await navigate({ action: 'commands' });
		return result.success ? (result.commands ?? null) : null;
	};
}

/**
 * Reads every agent and tab with its state (`maestro-cli nav overview`), for a
 * question about Maestro. Never raises the window.
 */
export function createOverviewReader(
	getWindow: () => BrowserWindow | null
): () => Promise<WorkspaceOverview | null> {
	const navigate = createNavigateRequester(getWindow);
	return async () => (await navigate({ action: 'overview' })).overview ?? null;
}

/**
 * Reads the tabs of the modal on top (`maestro-cli nav look modal`), so "show
 * me the Anthropic usage" can mean the tab the user is looking at. Never raises
 * the window, and no modal open is an empty list.
 */
export function createModalReader(
	getWindow: () => BrowserWindow | null
): () => Promise<OpenModalNames | null> {
	const navigate = createNavigateRequester(getWindow);
	return async () => {
		const { modal } = await navigate({ action: 'where' });
		if (!modal) return null;
		return {
			name: modal.label,
			tabs: [...modal.tabs, ...(modal.subTabs ?? [])].map((tab) => tab.label),
		};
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

function terminalTarget(
	agentSessionId: string,
	tabId: string,
	tabName: string | undefined
): OperatorTerminalTarget {
	return { agentSessionId, tabId, ...(tabName ? { tabName } : {}) };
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

/** The host of an address, for an acknowledgement; the address itself when it has none. */
function hostOf(address: string): string {
	try {
		return new URL(address).host || address;
	} catch {
		return address;
	}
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
		if (where.location?.groupChat) throw new VoiceDispatchError(OPERATOR_GROUP_CHAT_IN_FRONT);
		if (!where.location?.agentId) throw new VoiceDispatchError(OPERATOR_NO_AGENT);
		return where.location as NavigateLocation & { agentId: string };
	};

	/** A result the screen already shows: flashed, not spoken. */
	const quiet = (line: string): OperatorResult => {
		bridge.flash(line);
		return { ok: true, spoken: line, quiet: true };
	};

	const navigate = async (request: NavigateRequest): Promise<OperatorResult> =>
		navigated(request, await bridge.navigate(request));

	/** What an answered navigation is worth saying. */
	const navigated = (request: NavigateRequest, answer: NavigateResult): OperatorResult => {
		const result = requireNavigated(answer);
		switch (request.action) {
			case 'panel':
				return quiet(describePanelChange(request, result.panels));
			case 'command':
				return quiet(result.ran?.label ?? 'Done');
			case 'file':
				return quiet(`Opened ${result.file?.name ?? request.query}`);
			case 'browse':
				return quiet(hostOf(result.url ?? request.address));
			case 'overview':
				return { ok: true, spoken: `${result.overview?.agents.length ?? 0} agents.` };
			case 'commands':
				return { ok: true, spoken: `${result.commands?.length ?? 0} commands.` };
			case 'dismiss':
				if (result.moved) return quiet('Closed');
				return {
					ok: false,
					spoken: result.modal ? `${describeDismissed(result)}.` : OPERATOR_NOTHING_TO_CLOSE,
				};
			case 'type':
				return { ok: true, spoken: `${describeTyped(result)}.` };
			case 'erase':
				return { ok: true, spoken: `${describeErased(result)}.` };
			case 'scroll':
				// The user sees it move. Only a scroll with nowhere to go is worth a word.
				return result.moved
					? { ok: true, spoken: describeScroll(result.scroll), quiet: true }
					: quiet(describeScroll(result.scroll));
			case 'press':
				return quiet(describePress(result.pressed, request.mode, result.moved === true));
			case 'look':
				return { ok: true, spoken: `${result.screen?.targets.length ?? 0} things on screen.` };
			case 'unread-filter':
				return {
					ok: true,
					spoken: operatorUnreadFilterLine(result.filters ?? { agents: false, tabs: false }),
				};
			case 'where':
				// The modal on top is what the user is looking at, so it is said first.
				return {
					ok: true,
					spoken: `${result.modal ? `${describeModal(result.modal)}. ` : ''}${describeNavigateLocation(result.location)}.`,
				};
			case 'unread':
			case 'agent':
			case 'tab': {
				// A place already in front is where the user asked to be, not a failed walk.
				if (!result.moved && !('direction' in request)) {
					return { ok: true, spoken: `Already on ${describeLanding(result)}.` };
				}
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
					spoken: `${describeLanding(result)}.`,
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
			case 'composer-input':
				// `maestro-cli nav type`: the focused box, else the composer in front.
				return navigate({
					action: 'type',
					text: action.text,
					...(action.submit ? { submit: true } : {}),
				});

			case 'open-surface': {
				const surface = resolveUiSurface(action.surface);
				if (!surface) throw new VoiceDispatchError(`There is nothing called ${action.surface}.`);
				const refusal = surfaceEncoreRefusal(surface, options.getEncoreFeatures());
				// Spoken, so the menu arrow becomes a pause.
				if (refusal) return { ok: false, spoken: refusal.replace(/\s*→\s*/g, ', ') };
				const tab = action.tab
					? surface.tabs?.find((candidate) => candidate.id === action.tab)
					: undefined;
				// A surface that is one agent's ("agent settings") opens on the agent
				// in front, which is the agent its hotkey would act on.
				const needsAgent = surface.agentClick && !surface.agentOptional;
				const agent = needsAgent ? (await agentInFront()).agentId : undefined;
				bridge.openSurface({
					surface: surface.id,
					...(tab ? { tab: tab.id } : {}),
					...(agent ? { agent } : {}),
				});
				return quiet(tab ? `${surface.label}: ${tab.label}` : surface.label);
			}

			case 'panel':
				return navigate({
					action: 'panel',
					side: action.side,
					mode: action.mode,
					...(action.tab ? { tab: action.tab } : {}),
				});

			case 'run-command':
				return navigate({ action: 'command', id: action.id });

			case 'open-file':
				return navigate({ action: 'file', query: action.query });

			case 'browse':
				return navigate({ action: 'browse', address: action.address });

			case 'dismiss':
				return navigate({ action: 'dismiss' });

			case 'press': {
				const result = await bridge.navigate(action.request);
				if (result.code === 'needs-confirm') {
					const label = result.candidates?.[0] ?? action.request.name ?? 'that';
					return {
						ok: false,
						spoken: `${label}. Say yes to confirm.`,
						confirm: { ...action, request: { ...action.request, confirm: true } },
					};
				}
				return navigated(action.request, result);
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
				if (action.tab === 'terminal') return quiet(`New terminal on ${front.agentName}`);
				return quiet(action.url ? hostOf(action.url) : `New browser on ${front.agentName}`);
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
				return quiet(`Closed ${label}`);
			}

			case 'terminal-input': {
				// A chosen terminal is written as is: the user may have moved on since.
				const front = action.target ? null : await agentInFront();
				const agentId = action.target?.agentSessionId ?? front!.agentId;
				const agentName = front?.agentName ?? 'the agent';
				const data = action.submit ? `${action.text}\n` : action.text;
				// The chosen tab, else the terminal in front, else the agent's own.
				const tabRef =
					action.target?.tabId ??
					(front?.tabKind === 'terminal' && front.tabId ? front.tabId : undefined);
				const written = await bridge.writeTerminalTab(agentId, {
					...(tabRef ? { tabRef } : {}),
					data,
				});
				const verb = action.submit ? 'Running' : 'Typed';
				if (written.success) {
					return {
						ok: true,
						spoken: `${verb} in ${written.tabName ?? 'the terminal'}.`,
						...(written.tabId
							? { terminal: terminalTarget(agentId, written.tabId, written.tabName) }
							: {}),
					};
				}
				if (action.target) {
					throw new VoiceDispatchError(written.error ?? 'That terminal is gone');
				}
				// No terminal yet. A run opens one that starts with the command, as
				// `open-terminal --command` does.
				if (action.submit) {
					const opened = await bridge.openTerminalTab(agentId, { command: action.text });
					if (!opened.success) {
						throw new VoiceDispatchError(written.error ?? 'Could not open a terminal');
					}
					return { ok: true, spoken: `Running in a new terminal on ${agentName}.` };
				}
				// Typing needs a prompt to wait at: open an empty terminal, then type
				// into it (the write waits for its shell to start).
				const opened = await bridge.openTerminalTab(agentId, {});
				if (!opened.success || !opened.tabId) {
					throw new VoiceDispatchError(written.error ?? 'Could not open a terminal');
				}
				const typed = await bridge.writeTerminalTab(agentId, { tabRef: opened.tabId, data });
				if (!typed.success) {
					throw new VoiceDispatchError(typed.error ?? 'Could not type into the new terminal');
				}
				return {
					ok: true,
					spoken: `Typed in a new terminal on ${agentName}.`,
					terminal: terminalTarget(agentId, opened.tabId, typed.tabName),
				};
			}

			case 'report-working': {
				const names = roster
					.filter((agent) => options.isAgentWorking(agent.sessionId))
					.map((agent) => agent.name);
				return { ok: true, spoken: operatorWorkingLine(names), answer: true };
			}

			case 'answer': {
				const overview = await bridge.readOverview();
				if (!overview) throw new VoiceDispatchError('Maestro did not answer. Try again.');
				return {
					ok: true,
					spoken: answerWorkspaceQuestion(action.question, overview),
					answer: true,
				};
			}

			case 'ask-agents': {
				if (!action.members) {
					const overview = await bridge.readOverview();
					if (!overview) throw new VoiceDispatchError('Maestro did not answer. Try again.');
					const briefing = briefFleetRequest(action.audience, overview);
					if (briefing.kind === 'refuse') return { ok: false, spoken: briefing.spoken };
					return {
						ok: false,
						spoken: briefing.question,
						confirm: { ...action, members: briefing.members },
					};
				}
				const deliveries = await mapWithConcurrency(
					action.members,
					FLEET_SENDS_AT_ONCE,
					async ({ id, name }): Promise<FleetDelivery> => {
						const sent = await bridge.askInBackground(id, action.prompt);
						return sent.success ? { name } : { name, error: sent.error ?? 'It did not answer' };
					}
				);
				for (const { name, error } of deliveries) {
					if (error) logger.warn(`Voice request did not reach '${name}': ${error}`, 'ACappella');
				}
				return {
					ok: deliveries.some((delivery) => !delivery.error),
					spoken: fleetResultLine(deliveries),
					answer: true,
				};
			}
		}
	};
}
