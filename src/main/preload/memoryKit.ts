/**
 * Preload API for Memory Agents.
 *
 * Provides the window.maestro.memoryKit namespace.
 */

import { ipcRenderer } from 'electron';
import type {
	MemoryKitFinishRequest,
	MemoryKitPrepareRequest,
	MemoryKitReleaseRequest,
	MemoryKitResult,
} from '../memory-kit';

export interface MemoryKitApi {
	/** Before the agent exists: reserve its memory name and install the files. */
	prepare: (request: MemoryKitPrepareRequest) => Promise<MemoryKitResult>;
	/** Once its id is known: bind the name to the agent and add its Cue heartbeat/dream. */
	finish: (request: MemoryKitFinishRequest) => Promise<MemoryKitResult>;
	/** The agent was not created after all: give its reserved name (and files) back. */
	release: (request: MemoryKitReleaseRequest) => Promise<MemoryKitResult>;
}

export function createMemoryKitApi(): MemoryKitApi {
	return {
		prepare: (request: MemoryKitPrepareRequest): Promise<MemoryKitResult> =>
			ipcRenderer.invoke('memoryKit:prepare', request),
		finish: (request: MemoryKitFinishRequest): Promise<MemoryKitResult> =>
			ipcRenderer.invoke('memoryKit:finish', request),
		release: (request: MemoryKitReleaseRequest): Promise<MemoryKitResult> =>
			ipcRenderer.invoke('memoryKit:release', request),
	};
}
