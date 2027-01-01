/**
 * Preload API for Maestro's built-in Recursive Self-Improvement Loop.
 *
 * Exposes `window.maestro.selfImprove.*` to the renderer.
 */

import { ipcRenderer } from 'electron';
import type {
	AiSearchRequest,
	AiSearchResult,
	PlaybookRuleCategory,
	PlaybookRuleScope,
	SelfImproveState,
} from '../../shared/selfImprove';

export function createSelfImproveApi() {
	return {
		getState: (cwd: string): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:getState', cwd),

		setPaused: (cwd: string, paused: boolean): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:setPaused', cwd, paused),

		addRule: (params: {
			cwd: string;
			text: string;
			scope: PlaybookRuleScope;
			category?: PlaybookRuleCategory;
			pinned?: boolean;
		}): Promise<SelfImproveState> => ipcRenderer.invoke('selfImprove:addRule', params),

		deleteRule: (cwd: string, ruleId: string): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:deleteRule', cwd, ruleId),

		togglePinRule: (cwd: string, ruleId: string): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:togglePinRule', cwd, ruleId),

		rollback: (cwd: string, version: number): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:rollback', cwd, version),

		distillNow: (cwd: string, agentType?: string): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:distillNow', cwd, agentType),

		polishNow: (params: {
			sessionId: string;
			tabId?: string;
			cwd: string;
			agentType: string;
		}): Promise<{ dispatched: boolean; state: SelfImproveState; reason?: string }> =>
			ipcRenderer.invoke('selfImprove:polishNow', params),

		clearHistory: (cwd: string): Promise<SelfImproveState> =>
			ipcRenderer.invoke('selfImprove:clearHistory', cwd),

		aiSearch: (params: AiSearchRequest): Promise<AiSearchResult> =>
			ipcRenderer.invoke('selfImprove:aiSearch', params),

		onChanged: (handler: (state: SelfImproveState) => void): (() => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, state: SelfImproveState) =>
				handler(state);
			ipcRenderer.on('selfImprove:changed', wrapped);
			return () => {
				ipcRenderer.removeListener('selfImprove:changed', wrapped);
			};
		},
	};
}

export type SelfImproveApi = ReturnType<typeof createSelfImproveApi>;
