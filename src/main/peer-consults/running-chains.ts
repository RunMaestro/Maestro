/**
 * The consult chain each AI tab's latest turn ran in.
 *
 * A turn learns its chain at spawn (a delegated turn arrives with one, a root
 * turn mints one) and only the agent's own shell is told. A message Maestro
 * sends by itself once that turn ends (Auto Drive) continues the same work, so
 * it must spend the same budget: with a fresh one, two agents that wake each
 * other would never run out.
 *
 * In memory, newest tabs only: a chain matters while its work is going on.
 */

import type { ConsultChain } from '../../shared/consultBudget';

const MAX_REMEMBERED_CHAINS = 500;

const chains = new Map<string, ConsultChain>();

/** Record the chain a turn spawned in. `undefined` (no peer source) forgets the last one. */
export function noteTurnConsultChain(
	processSessionId: string,
	chain: ConsultChain | undefined
): void {
	chains.delete(processSessionId);
	if (!chain) return;
	chains.set(processSessionId, chain);
	if (chains.size > MAX_REMEMBERED_CHAINS) {
		const oldest = chains.keys().next().value;
		if (oldest !== undefined) chains.delete(oldest);
	}
}

/** The chain the process's latest turn ran in, if it had one. */
export function getTurnConsultChain(processSessionId: string): ConsultChain | undefined {
	return chains.get(processSessionId);
}
