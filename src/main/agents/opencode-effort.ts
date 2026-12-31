/**
 * What the installed OpenCode can do with an effort level: which form its
 * version takes, and which levels each model lists.
 *
 * One reader serves the pickers (`AgentDetector.discoverConfigOptions()`) and
 * every spawn path (`withEffortSupport()`), so a level a picker offers is a
 * level the turn sends. It holds no Electron dependency: the CLI uses it too.
 */

import { execFileNoThrow } from '../utils/execFile';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { getExpandedEnv } from './path-prober';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import {
	hasPerModelEffort,
	openCodeEffortForm,
	parseOpenCodeVerboseModels,
	readOpenCodeModelVariants,
	splitOpenCodeVariant,
	type OpenCodeEffortSupport,
} from '../../shared/opencodeModelVariant';

const LOG_CONTEXT = '[OpenCodeEffort]';

/** Bound on each OpenCode call that reads the version or the models' variants. */
const OPENCODE_EFFORT_TIMEOUT_MS = 15_000;

/** Same lifetime as the detector's model list. */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

/** Keyed by binary. The promise is kept so callers share one read. */
const cache = new Map<
	string,
	{ support: Promise<OpenCodeEffortSupport | null>; timestamp: number }
>();

/** Forget every install's levels, so the next read asks OpenCode again. */
export function clearOpenCodeEffortCache(): void {
	cache.clear();
}

/** Read the version and the models of one install, or null when it cannot take a level. */
async function readSupport(command: string): Promise<OpenCodeEffortSupport | null> {
	const opts = { env: getExpandedEnv(), timeout: OPENCODE_EFFORT_TIMEOUT_MS };
	try {
		const version = await execFileNoThrow(command, ['--version'], undefined, opts);
		const form = version.exitCode === 0 ? openCodeEffortForm(version.stdout) : null;
		if (!form) return null;

		const args = form === 'model' ? ['api', 'GET', '/api/model'] : ['models', '--verbose'];
		const result = await execFileNoThrow(command, args, undefined, opts);
		if (result.exitCode !== 0) {
			logger.warn('OpenCode variant discovery failed', LOG_CONTEXT, {
				exitCode: result.exitCode,
				stderr: result.stderr,
			});
			return null;
		}
		if (form === 'model') {
			const catalogue = parseJsonWithBom(result.stdout);
			return { form, levelsFor: (model) => readOpenCodeModelVariants(catalogue, model) };
		}
		const models = parseOpenCodeVerboseModels(result.stdout);
		return { form, levelsFor: (model) => models.get(splitOpenCodeVariant(model).model) };
	} catch (error) {
		void captureException(error, { operation: 'agent:variantDiscovery', agentId: 'opencode' });
		logger.warn('Could not read the OpenCode model catalogue', LOG_CONTEXT, { error });
		return null;
	}
}

/**
 * What `command` can do with a level for `model`, or null when that cannot be
 * told. An answer that does not know the model (a failed read, or a service
 * still loading its providers) is not kept: the next call asks again.
 */
export async function getOpenCodeEffortSupport(
	command: string,
	model: string,
	options: { forceRefresh?: boolean; ttlMs?: number } = {}
): Promise<OpenCodeEffortSupport | null> {
	const { forceRefresh = false, ttlMs = DEFAULT_CACHE_TTL_MS } = options;
	let cached = cache.get(command);
	if (forceRefresh || !cached || Date.now() - cached.timestamp >= ttlMs) {
		cached = { support: readSupport(command), timestamp: Date.now() };
		cache.set(command, cached);
	}
	const support = await cached.support;
	if (support?.levelsFor(model) === undefined && cache.get(command) === cached) {
		cache.delete(command);
	}
	return support;
}

/**
 * Add what `applyAgentConfigOverrides()` needs to place this turn's effort, for
 * a provider whose levels differ per model. Every spawn path calls it on the
 * overrides it is about to apply; other providers, and a turn with no effort or
 * no model, pass through without running anything.
 *
 * A remote turn gets no answer. The remote host has its own OpenCode, whose
 * version and models this machine cannot tell, and guessing either can fail the
 * turn, so the level is left off there.
 *
 * @param target.command - The binary the turn will run.
 */
export async function withEffortSupport<
	T extends {
		agentConfigValues?: Record<string, any>;
		sessionCustomModel?: string;
		sessionCustomEffort?: string;
	},
>(
	agentId: string | undefined,
	target: { command: string; remote: boolean },
	overrides: T
): Promise<T & { effortSupport?: OpenCodeEffortSupport }> {
	if (!hasPerModelEffort(agentId) || target.remote) return overrides;
	const effort = overrides.sessionCustomEffort || overrides.agentConfigValues?.reasoningEffort;
	const model = overrides.sessionCustomModel || overrides.agentConfigValues?.model;
	if (!effort || typeof model !== 'string' || !model.trim()) return overrides;
	const support = await getOpenCodeEffortSupport(target.command, model.trim());
	return support ? { ...overrides, effortSupport: support } : overrides;
}
