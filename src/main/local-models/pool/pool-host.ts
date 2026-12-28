/**
 * The lending side of the Maestro Pool: what this computer offers the user's
 * other machines, and the jobs it runs for them.
 *
 * Off by default (`pool-settings.ts`). When it is on, a job still runs only
 * for a caller the WebSocket route admitted with the per-boot secret, while this
 * computer is on mains power, with the exact model file asked for, and while
 * nobody here is waiting on a model. The person at this keyboard comes first.
 *
 * A job is one call to a local model and its answer. It reaches no agent, tab,
 * file or tool, and neither side of it is logged. It runs on the engines here and
 * never goes back to the pool, so it cannot be passed on to a third computer.
 */

import {
	parsePoolJob,
	POOL_JOB_TIMEOUT_MS,
	POOL_MAX_JOBS,
	type PoolJobReply,
	type PoolOffer,
	type PoolOutput,
	type PoolRefusal,
	type PoolWork,
} from '../../../shared/local-models/pool';
import { decodeWavPcm16, int16ToFloat32 } from '../../../shared/audio/pcm';
import { isOnBattery } from '../../power-source';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { classifyTextHere } from '../classifier';
import { embedTextsHere } from '../embeddings';
import { isLocalModelCancelled, isLocalModelEndpointError, isLocalModelError } from '../errors';
import { isInstalled } from '../model-store';
import { getOnnxEncoderPool } from '../onnx-encoder';
import { loadedModelServerTarget } from '../server/server-endpoint';
import { getSpeechToTextPool, transcribeSamplesHere } from '../speech-to-text';
import { isInteractiveLocalTaskRunning } from '../task-router';
import { generateTextHere, getLocalTextEngine } from '../text-gen';
import { encodeVectors } from '../vectors';
import { installedPoolModels, poolModel } from './pool-models';
import { readPoolSettings } from './pool-settings';

const LOG_CONTEXT = '[MaestroPool]';

/** Jobs running or waiting here, by caller connection and job id. */
const jobs = new Map<string, AbortController>();

/** Two callers may pick the same job id; a caller can only cancel its own. */
function jobKey(callerId: string, jobId: string): string {
	return `${callerId}:${jobId}`;
}

export function runningPoolJobs(): number {
	return jobs.size;
}

function isBusy(): boolean {
	return jobs.size >= POOL_MAX_JOBS || isInteractiveLocalTaskRunning();
}

/** What this computer can do for the others now. Not sharing says nothing else about itself. */
export async function getPoolOffer(): Promise<PoolOffer> {
	if (!(await readPoolSettings()).share) {
		return { sharing: false, onBattery: false, busy: false, models: [] };
	}
	const resident = new Set([
		getLocalTextEngine().loadedModelId,
		...getOnnxEncoderPool().loadedModelIds,
		...getSpeechToTextPool().loadedModelIds,
	]);
	const models = await Promise.all(
		(await installedPoolModels()).map(async ({ id, digest }) => ({
			id,
			digest,
			loaded: resident.has(id) || (await loadedModelServerTarget(id)) !== null,
		}))
	);
	return { sharing: true, onBattery: isOnBattery(), busy: isBusy(), models };
}

function refuse(refusal: PoolRefusal, message: string): PoolJobReply {
	return { ok: false, refusal, message };
}

/** Run one call on the engines of this computer, and answer it as it is sent back. */
async function runWork(modelId: string, work: PoolWork, signal: AbortSignal): Promise<PoolOutput> {
	switch (work.kind) {
		case 'text-gen': {
			const { kind, ...call } = work;
			const { text, tokensIn, tokensOut } = await generateTextHere({
				...call,
				source: { type: 'local', modelId },
				signal,
			});
			return {
				kind,
				text,
				...(tokensIn !== undefined ? { tokensIn } : {}),
				...(tokensOut !== undefined ? { tokensOut } : {}),
			};
		}
		case 'embedding': {
			const vectors = await embedTextsHere(modelId, work.texts, { mode: work.mode, signal });
			return {
				kind: work.kind,
				vectors: encodeVectors(vectors),
				dimensions: vectors[0].length,
			};
		}
		case 'classifier':
			return { kind: work.kind, ...(await classifyTextHere(modelId, work.text, { signal })) };
		case 'stt': {
			const { pcm } = decodeWavPcm16(Buffer.from(work.audio, 'base64'));
			const text = await transcribeSamplesHere(modelId, int16ToFloat32(pcm), {
				...(work.language ? { language: work.language } : {}),
				...(work.vocabulary ? { vocabulary: work.vocabulary } : {}),
				signal,
			});
			return { kind: work.kind, text };
		}
	}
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
	if (!(await readPoolSettings()).share) {
		return refuse('not-sharing', 'It does not share its models.');
	}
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
		if (model.kind !== job.work.kind) {
			return refuse('invalid', `${model.name} does not run this kind of work.`);
		}
		logger.info(`Running a pool job on ${model.id}`, LOG_CONTEXT);
		const signal = AbortSignal.any([
			controller.signal,
			callerGone,
			AbortSignal.timeout(POOL_JOB_TIMEOUT_MS),
		]);
		return { ok: true, output: await runWork(model.id, job.work, signal) };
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
