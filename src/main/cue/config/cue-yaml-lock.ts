/**
 * Shared per-projectRoot async serialization lock for all `cue.yaml` writers.
 *
 * Every surface that mutates `<projectRoot>/.maestro/cue.yaml` (CueEngine
 * remote toggles & saveSettings, IPC `cue:writeYaml` / `cue:deleteYaml`,
 * `cue-scheduled-tasks`, `cue-subscription-edit`, `cue-pipeline-rename`, and
 * `cue-self-destruct`) routes its read-modify-write cycle through
 * {@link withCueYamlLock}. This prevents concurrent writers from racing each
 * other and silently clobbering edits.
 *
 * Re-entrancy: uses `AsyncLocalStorage` to track locks already held by the
 * current async execution context so a locked outer workflow (for example
 * `CueEngine.selfDestructSubscription`) calling a locked inner helper
 * (`removeSubscriptionFromYaml`) never deadlocks on the same `projectRoot`.
 *
 * Error isolation: a rejected job does not poison subsequent queued writers -
 * the next queued job runs regardless of how the previous settled.
 *
 * Electron-free so desktop, standalone headless engine, and CLI share it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'path';

const heldLocksStorage = new AsyncLocalStorage<Set<string>>();
const yamlWriteChains = new Map<string, Promise<unknown>>();

function normalizeRootKey(projectRoot: string): string {
	return path.resolve(projectRoot);
}

/**
 * Execute `work` exclusively for `projectRoot` relative to all other
 * `withCueYamlLock` callers targeting the same resolved path.
 */
export async function withCueYamlLock<T>(
	projectRoot: string,
	work: () => T | Promise<T>
): Promise<T> {
	const key = normalizeRootKey(projectRoot);
	const held = heldLocksStorage.getStore();
	if (held?.has(key)) {
		return await work();
	}

	const prev = yamlWriteChains.get(key) ?? Promise.resolve();
	const run = (): Promise<T> => {
		const nextHeld = new Set(held);
		nextHeld.add(key);
		return heldLocksStorage.run(nextHeld, () => Promise.resolve().then(work));
	};

	const next = prev.then(run, run);
	yamlWriteChains.set(key, next);
	try {
		return await next;
	} finally {
		if (yamlWriteChains.get(key) === next) {
			yamlWriteChains.delete(key);
		}
	}
}
