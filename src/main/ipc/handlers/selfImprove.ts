/**
 * Self-Improvement Loop (Auto-Optimize) IPC Handlers.
 *
 * Configures `selfImproveService` with main-process dependencies, broadcasts
 * live state updates over `selfImprove:changed`, and exposes inspection and
 * playbook-management channels to the renderer.
 */

import { ipcMain, type App, type BrowserWindow } from 'electron';
import type Store from 'electron-store';
import type { ProcessManager } from '../../process-manager';
import type { AgentDetector } from '../../agents';
import type { AgentConfigsData, MaestroSettings, SessionsData } from '../../stores/types';
import type { WindowRegistry } from '../../window-registry';
import { isWebContentsAvailable, type SafeSendFn } from '../../utils/safe-send';
import { selfImproveService } from '../../self-improve';
import { captureLiveBrowserSnapshot } from '../../self-improve/browser-probe';
import {
	isHttpOrHttpsUrl,
	type AiSearchRequest,
	type PlaybookRuleCategory,
	type PlaybookRuleScope,
	type SelfImproveState,
} from '../../../shared/selfImprove';

const SHARED_BROWSER_TAB_PARTITION = 'persist:maestro-browser-session-shared';
const EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX = 'maestro-ephemeral-';

export interface SelfImproveHandlerDependencies {
	app: App;
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	settingsStore: Store<MaestroSettings>;
	agentConfigsStore: Store<AgentConfigsData>;
	sessionsStore: Store<SessionsData>;
	getMainWindow: () => BrowserWindow | null;
	getWindowRegistry?: () => WindowRegistry | null;
	safeSend: SafeSendFn;
}

let unsubscribeChanges: (() => void) | null = null;

export function registerSelfImproveHandlers(deps: SelfImproveHandlerDependencies): void {
	const {
		app,
		getProcessManager,
		getAgentDetector,
		settingsStore,
		agentConfigsStore,
		sessionsStore,
		getMainWindow,
		getWindowRegistry,
		safeSend,
	} = deps;

	selfImproveService.configure({
		getProcessManager,
		getAgentDetector,
		settingsStore,
		agentConfigsStore,
		getUserDataPath: () => app.getPath('userData'),
		isTabReadOnly: (sessionId, tabId) => {
			const sessions = sessionsStore.get('sessions', []) as Array<{
				id?: string;
				readOnlyMode?: boolean;
				aiTabs?: Array<{ id?: string; readOnlyMode?: boolean; permissionMode?: string }>;
			}>;
			const session = sessions.find((s) => s.id === sessionId);
			if (!session) return false;
			if (tabId && Array.isArray(session.aiTabs)) {
				const tab = session.aiTabs.find((t) => t.id === tabId);
				if (tab) {
					return tab.readOnlyMode === true || tab.permissionMode === 'readonly';
				}
			}
			return session.readOnlyMode === true;
		},
		captureBrowserSnapshot: async (sessionId) => {
			const sessions = sessionsStore.get('sessions', []) as Array<{
				id?: string;
				activeBrowserTabId?: string | null;
				browserTabs?: Array<{
					id?: string;
					url?: string;
					partition?: string;
					ephemeral?: boolean;
					hiddenFromAgent?: boolean;
				}>;
			}>;
			const session = sessions.find((s) => s.id === sessionId);
			const tabs = Array.isArray(session?.browserTabs) ? session.browserTabs : [];
			const visibleTabs = tabs.filter(
				(t) => !t.hiddenFromAgent && typeof t.url === 'string' && isHttpOrHttpsUrl(t.url)
			);
			const preferred =
				visibleTabs.find((t) => t.id && t.id === session?.activeBrowserTabId) ?? visibleTabs[0];
			if (!preferred?.url) return null;

			const shareBrowserSession = settingsStore.get('shareBrowserSession', true) !== false;
			const isEphemeral =
				preferred.ephemeral === true ||
				(typeof preferred.partition === 'string' &&
					preferred.partition.startsWith(EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX));
			const partition = isEphemeral
				? preferred.partition
				: shareBrowserSession
					? SHARED_BROWSER_TAB_PARTITION
					: preferred.partition;

			return captureLiveBrowserSnapshot({ url: preferred.url, partition });
		},
		dispatchContinuation: ({ sessionId, tabId, prompt }) => {
			const registry = getWindowRegistry?.();
			const ownerWindowId = registry?.getWindowForSession(sessionId);
			const ownerEntry = ownerWindowId ? registry?.get(ownerWindowId) : undefined;
			const targetWindow =
				ownerEntry && !ownerEntry.browserWindow.isDestroyed()
					? ownerEntry.browserWindow
					: getMainWindow();
			if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
				return false;
			}
			// Yield briefly so the renderer finishes processing `process:exit` and
			// transitions the tab to idle before the auto-refinement prompt arrives.
			setTimeout(() => {
				if (!isWebContentsAvailable(targetWindow)) return;
				targetWindow.webContents.send('remote:executeCommand', sessionId, prompt, 'ai', tabId);
			}, 120);
			return true;
		},
	});

	unsubscribeChanges?.();
	unsubscribeChanges = selfImproveService.onChange((state: SelfImproveState) => {
		safeSend('selfImprove:changed', state);
	});

	ipcMain.handle('selfImprove:getState', async (_event, cwd: string) => {
		return selfImproveService.getState(cwd);
	});

	ipcMain.handle('selfImprove:setPaused', async (_event, cwd: string, paused: boolean) => {
		return selfImproveService.setWorkspacePaused(cwd, paused);
	});

	ipcMain.handle(
		'selfImprove:addRule',
		async (
			_event,
			params: {
				cwd: string;
				text: string;
				scope: PlaybookRuleScope;
				category?: PlaybookRuleCategory;
				pinned?: boolean;
			}
		) => {
			return selfImproveService.addRule(params);
		}
	);

	ipcMain.handle('selfImprove:deleteRule', async (_event, cwd: string, ruleId: string) => {
		return selfImproveService.deleteRule(cwd, ruleId);
	});

	ipcMain.handle('selfImprove:togglePinRule', async (_event, cwd: string, ruleId: string) => {
		return selfImproveService.togglePinRule(cwd, ruleId);
	});

	ipcMain.handle('selfImprove:rollback', async (_event, cwd: string, version: number) => {
		return selfImproveService.rollbackToVersion(cwd, version);
	});

	ipcMain.handle('selfImprove:distillNow', async (_event, cwd: string, agentType?: string) => {
		return selfImproveService.distillPlaybook(cwd, agentType, 'Manual playbook optimization');
	});

	ipcMain.handle(
		'selfImprove:polishNow',
		async (
			_event,
			params: { sessionId: string; tabId?: string; cwd: string; agentType: string }
		) => {
			return selfImproveService.polishNow(params);
		}
	);

	ipcMain.handle('selfImprove:clearHistory', async (_event, cwd: string) => {
		return selfImproveService.clearHistory(cwd);
	});

	ipcMain.handle('selfImprove:aiSearch', async (_event, params: AiSearchRequest) => {
		return selfImproveService.aiSearch(params);
	});
}
