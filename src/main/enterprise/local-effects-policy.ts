/**
 * Calling-actor context for local-effect IPC handlers (`PM-04`).
 *
 * Tracks whether an `ipcMain` invocation originated from a local Electron
 * desktop window (`actor: 'desktop'`) or crossed the web-server IPC bridge
 * (`actor: 'browser'` or `actor: 'cli'`).
 *
 * Mutating Desktop/CLI-only IPC handlers MUST capture
 * `const actor = callingLocalEffectActor(event)` synchronously BEFORE their
 * first `await`, and reject whenever `actor.actor !== 'desktop'`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { CuePolicyError } from '../cue/policy/cue-policy-receipt-ledger';

export type BrowserEffectActor =
	| { actor: 'desktop' }
	| { actor: 'browser'; clientId?: string; userId?: string }
	| { actor: 'cli'; clientId?: string };

const localEffectActorStorage = new AsyncLocalStorage<BrowserEffectActor>();

/**
 * Run `fn` with `actor` bound as the calling local-effect actor for synchronous
 * reads and every `await` inside it.
 */
export function runWithLocalEffectActor<T>(actor: BrowserEffectActor, fn: () => T): T {
	return localEffectActorStorage.run(actor, fn);
}

/**
 * Return the calling actor for the current IPC handler invocation.
 *
 * Reads the AsyncLocalStorage context established by the web-server bridge
 * first. When an IPC `event` is also supplied and carries the synthetic bridge
 * marker (`event.type === 'bridge'`), falls back to deriving the non-desktop
 * actor from the event so direct tests or callers outside `runWithLocalEffectActor`
 * still fail closed.
 */
export function callingLocalEffectActor(event?: unknown): BrowserEffectActor {
	const stored = localEffectActorStorage.getStore();
	if (stored) return stored;

	if (event && typeof event === 'object' && (event as { type?: unknown }).type === 'bridge') {
		const bridgeEvent = event as { cli?: unknown; clientId?: unknown };
		const clientId = typeof bridgeEvent.clientId === 'string' ? bridgeEvent.clientId : undefined;
		if (bridgeEvent.cli === true) {
			return { actor: 'cli', ...(clientId ? { clientId } : {}) };
		}
		return { actor: 'browser', ...(clientId ? { clientId } : {}) };
	}

	return { actor: 'desktop' };
}

/**
 * Fail closed unless `actor.actor === 'desktop'`.
 */
export function assertDesktopActor(actor: BrowserEffectActor, channel: string): void {
	if (actor.actor !== 'desktop') {
		throw new CuePolicyError(
			'CUE_REMOTE_ACTOR_FORBIDDEN',
			`Channel "${channel}" is restricted to the Maestro desktop app and local maestro-cli (caller: ${actor.actor}).`
		);
	}
}
