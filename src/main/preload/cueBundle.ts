/**
 * Preload API for Cue bundles
 *
 * Exposes window.maestro.cueBundle.* - export a pipeline or an agent,
 * inspect a bundle, plan or run an import - plus the round trip main uses to
 * hand imported agents to the renderer, which owns them.
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { CueBundleAgentChange } from '../../shared/cue-bundle-types';
import type {
	CueBundleExportOutcome,
	CueBundleExportRequest,
	CueBundleImportOutcome,
	CueBundleImportRequest,
	CueBundleInspectOutcome,
} from '../cue-bundle-service';

export type { CueBundleAgentChange };

const invoke = bindInvoke('cueBundle');

export function createCueBundleApi() {
	return {
		export: invoke<[request: CueBundleExportRequest], CueBundleExportOutcome>('export'),

		/** Open dialog for a bundle zip. Null when cancelled. */
		chooseFile: invoke<[], string | null>('chooseFile'),

		inspect: (bundlePath: string): Promise<CueBundleInspectOutcome> =>
			ipcRenderer.invoke('cueBundle:inspect', { bundlePath }),

		import: invoke<[request: CueBundleImportRequest], CueBundleImportOutcome>('import'),

		/** Main asks the renderer to add the agents an import brings. */
		onApplyAgents: (
			callback: (change: CueBundleAgentChange, responseChannel: string) => void
		): (() => void) => subscribeIpc('cueBundle:applyAgents', callback),

		sendApplyAgentsResponse: (
			responseChannel: string,
			result: { ok: true } | { ok: false; error: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}

export type CueBundleApi = ReturnType<typeof createCueBundleApi>;
