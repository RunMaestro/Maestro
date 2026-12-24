/**
 * The lending side of the Maestro Pool: what this computer offers the user's
 * other machines, and the jobs it runs for them.
 *
 * Off by default (`localModelsPool.share`). When it is on, a job still runs only
 * for a caller the WebSocket route admitted with the per-boot secret, while this
 * computer is on mains power, with the exact model file asked for, and while
 * nobody here is waiting on a model. The person at this keyboard comes first.
 *
 * A job is a prompt in and text out. It reaches no agent, tab, file or tool, and
 * neither the prompt nor the answer is logged.
 */

import {
	parsePoolJob,
	parsePoolSettings,
	POOL_JOB_TIMEOUT_MS,
	POOL_MAX_JOBS,
	type PoolJobReply,
	type PoolOffer,
	type PoolRefusal,
	type PoolSettings,
} from '../../../shared/local-models/pool';
import { isOnBattery } from '../../power-source';
import { getSettingsStore } from '../../stores/getters';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { isLocalModelCancelled, isLocalModelEndpointError, isLocalModelError } from '../errors';
import { isInstalled } from '../model-store';
import { loadedModelServerTarget } from '../server/server-endpoint';
import { isInteractiveLocalTaskRunning } from '../task-router';
import { generateText, getLocalTextEngine } from '../text-gen';
import { installedPoolModels, poolModel } from './pool-models';

const LOG_CONTEXT = '[MaestroPool]';

/** Jobs running or waiting here, by caller connection and job id. */
const jobs = new Map<string, AbortController>();

/** Two callers may pick the same job id; a caller can only cancel its own. */
function jobKey(callerId: string, jobId: string): string {
	return `${callerId}:${jobId}`;
}

export function readPoolSettings(): PoolSettings {
	return parsePoolSettings(getSettingsStore().get('localModelsPool'));
}

export function runningPoolJobs(): number {
	return jobs.size;
}

function isBusy(): boolean {
	return jobs.size >= POOL_MAX_JOBS || isInteractiveLocalTaskRunning();
}

/** What this computer can do for the others now. Not sharing says nothing else about itself. */
export async function getPoolOffer(): Promise<PoolOffer> {
	if (!readPoolSettings().share) {
		return { sharing: false, onBattery: false, busy: false, models: [] };
	}
	const resident = getLocalTextEngine().loadedModelId;
	const models = await Promise.all(
		(await installedPoolModels()).map(async ({ id, digest }) => ({
			id,
			digest,
			loaded: id === resident || (await loadedModelServerTarget(id)) !== null,
		}))
	);
	return { sharing: true, onBattery: isOnBattery(), busy: isBusy(), models };
}

function refuse(refusal: PoolRefusal, message: string): PoolJobReply {
	return { ok: false, refusal, message };
}

/**
 * Run one job for another machine. `callerGone` fires when its connection
 * closes, which stops the job: nobody is left to read the answer.
 */
export async function runPoolJob(
	callerId: string,
	request: unknown,
	callerGone: AbortSignal
): Promise<PoolJobReply> {
	if (!readPoolSettings().share) return refuse('not-sharing', 'It does not share its models.');
	const job = parsePoolJob(request);
	if (!job) return refuse('invalid', 'It could not read the request.');
	const key = jobKey(callerId, job.jobId);
	if (jobs.has(key)) return refuse('invalid', 'It already runs a job with this id.');
	if (isOnBattery()) return refuse('on-battery', 'It is on battery.');
	if (isBusy()) return refuse('busy', 'It is busy.');

	// Taken before the first await, so two jobs that arrive together cannot both pass the limit.
	const controller = new AbortController();
	jobs.set(key, controller);
	try {
		const model = poolModel(job.model);
		if (!model || model.digest !== job.digest || !(await isInstalled(model.id))) {
			return refuse('model-unavailable', 'It does not have the same model file.');
		}
		logger.info(`Running a pool job on ${model.id}`, LOG_CONTEXT);
		const result = await generateText({
			source: { type: 'local', modelId: model.id },
			prompt: job.prompt,
			...(job.system ? { system: job.system } : {}),
			maxTokens: job.maxTokens,
			temperature: job.temperature,
			...(job.jsonSchema ? { jsonSchema: job.jsonSchema } : {}),
			...(job.contextTokens !== undefined ? { contextTokens: job.contextTokens } : {}),
			signal: AbortSignal.any([
				controller.signal,
				callerGone,
				AbortSignal.timeout(POOL_JOB_TIMEOUT_MS),
			]),
		});
		return {
			ok: true,
			text: result.text,
			...(result.tokensIn !== undefined ? { tokensIn: result.tokensIn } : {}),
			...(result.tokensOut !== undefined ? { tokensOut: result.tokensOut } : {}),
		};
	} catch (error) {
		if (isLocalModelCancelled(error)) return refuse('cancelled', 'The job was cancelled.');
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`Pool job failed: ${message}`, LOG_CONTEXT);
		// A classified failure (a model that will not load) is expected; anything else is a bug.
		if (!isLocalModelError(error) && !isLocalModelEndpointError(error)) {
			void captureException(error instanceof Error ? error : new Error(message), {
				operation: 'localModels:pool:job',
			});
		}
		return refuse('failed', message);
	} finally {
		jobs.delete(key);
	}
}

/** Stop a job this caller started. False when it is already over. */
export function cancelPoolJob(callerId: string, jobId: unknown): boolean {
	if (typeof jobId !== 'string') return false;
	const controller = jobs.get(jobKey(callerId, jobId));
	controller?.abort();
	return controller !== undefined;
}
