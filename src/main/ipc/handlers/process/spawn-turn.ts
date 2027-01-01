import type { ProcessManager } from '../../../process-manager';
import type { ProcessConfig, SpawnResult } from '../../../process-manager/types';
import { powerManager } from '../../../power-manager';

/**
 * Keep the computer awake until a spawned agent turn exits. Terminals hold no
 * block.
 *
 * The exit listener releases the block, on every exit. A spawn that fails emits
 * no exit, so call this only once the spawn has succeeded. Do not add the block
 * first and release it on failure: a spawn can be refused because a live turn
 * already owns the session id, and that turn holds the same block.
 */
export function holdAwakeForTurn(config: Pick<ProcessConfig, 'sessionId' | 'toolType'>): void {
	if (config.toolType !== 'terminal') {
		powerManager.addBlockReason(`session:${config.sessionId}`);
	}
}

/** Spawn an agent turn and keep the computer awake until it exits. */
export function spawnTurn(
	processManager: Pick<ProcessManager, 'spawn'>,
	config: ProcessConfig
): SpawnResult {
	const result = processManager.spawn(config);
	if (result.success) holdAwakeForTurn(config);
	return result;
}
