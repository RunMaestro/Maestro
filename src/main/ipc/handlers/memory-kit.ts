/**
 * Memory Agent IPC handlers.
 *
 * - memoryKit:prepare - before the agent exists: reserve its memory name, install the files
 * - memoryKit:finish - once its id is known: bind the name to it and add its Cue heartbeat/dream
 * - memoryKit:release - the agent was not created after all: give the reservation back
 */
import { ipcMain } from 'electron';
import { withIpcErrorLogging, CreateHandlerOptions } from '../../utils/ipcHandler';
import {
	finishMemoryKit,
	prepareMemoryKit,
	releaseMemoryKit,
	type MemoryKitFinishRequest,
	type MemoryKitPrepareRequest,
	type MemoryKitReleaseRequest,
	type MemoryKitResult,
} from '../../memory-kit';

const handlerOpts = (operation: string): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context: '[MemoryKit]',
	operation,
});

export function registerMemoryKitHandlers(): void {
	ipcMain.handle(
		'memoryKit:prepare',
		withIpcErrorLogging(
			handlerOpts('prepare'),
			async (request: MemoryKitPrepareRequest): Promise<MemoryKitResult> =>
				prepareMemoryKit(request)
		)
	);
	ipcMain.handle(
		'memoryKit:finish',
		withIpcErrorLogging(
			handlerOpts('finish'),
			async (request: MemoryKitFinishRequest): Promise<MemoryKitResult> => finishMemoryKit(request)
		)
	);
	ipcMain.handle(
		'memoryKit:release',
		withIpcErrorLogging(
			handlerOpts('release'),
			async (request: MemoryKitReleaseRequest): Promise<MemoryKitResult> =>
				releaseMemoryKit(request)
		)
	);
}
