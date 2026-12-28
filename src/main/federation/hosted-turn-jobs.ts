/**
 * Turns of a hosted agent that a renderer asked for and keeps the record of (the inline wizard),
 * run on the agent's host through `hostedTurnRunner()`.
 *
 * A renderer starts a turn under an id it chose and then waits for that id, a short wait at a time.
 * Starting a known id joins it, and a wait never starts one, so a browser whose socket dropped
 * between the two asks again without the prompt running twice.
 */

import { admitTurnImages } from '../../shared/maestro-lib/launch/image-delivery';
import type { AgentRunRequest } from '../../shared/maestro-lib/client/agent-run';
import { hostedTurnRunner } from '../utils/hosted-launch-guard';
import type { HostedAgentTurnResult } from '../utils/hosted-agent-turn';

/** One wait. Under the web bridge's own reply timeout, so a waiting browser is always answered. */
const WAIT_MS = 20_000;
/** How long an answer nobody has read is kept: a browser may have been asleep. */
const KEEP_FINISHED_MS = 60 * 60_000;

export interface HostedTurnRequest extends Pick<AgentRunRequest, 'model' | 'effort' | 'images'> {
	prompt: string;
	/** A host refuses `standard` for a turn nobody can answer a prompt of, so it is not offered. */
	permissionMode: 'readonly' | 'full';
	timeoutMs: number;
}

export type HostedTurnWait =
	| HostedAgentTurnResult
	| { status: 'running' }
	/** This id was never started here, or its answer is too old to be kept. */
	| { status: 'unknown' };

interface Job {
	controller: AbortController;
	result: Promise<HostedAgentTurnResult>;
}

const jobs = new Map<string, Job>();

const text = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() ? value : undefined;

/** Read a renderer's request. Throws on one that cannot be run as it was asked. */
export function readHostedTurnRequest(value: unknown): HostedTurnRequest {
	const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
	const prompt = text(raw.prompt);
	if (!prompt) throw new Error('Missing prompt');
	if (raw.permissionMode !== 'readonly' && raw.permissionMode !== 'full') {
		throw new Error('permissionMode must be readonly or full');
	}
	if (typeof raw.timeoutMs !== 'number' || !(raw.timeoutMs > 0)) {
		throw new Error('timeoutMs must be a positive number');
	}
	if (raw.images !== undefined && !Array.isArray(raw.images)) {
		throw new Error('images must be a list');
	}
	const model = text(raw.model);
	const effort = text(raw.effort);
	return {
		prompt,
		permissionMode: raw.permissionMode,
		timeoutMs: raw.timeoutMs,
		...(model ? { model } : {}),
		...(effort ? { effort } : {}),
		...(raw.images?.length ? { images: raw.images as string[] } : {}),
	};
}

/**
 * Start a turn of agent record `agentId` under `turnId`, or join the one that has that id. Throws
 * when the agent is not hosted: the caller planned a turn for a host, and none runs here instead.
 * `inlineImages` turns this machine's image refs into data URLs.
 */
export function startHostedTurn(
	agentId: string,
	turnId: string,
	request: HostedTurnRequest,
	inlineImages: (images: unknown[]) => Promise<unknown[]>
): void {
	if (jobs.has(turnId)) return;
	const run = hostedTurnRunner(agentId);
	if (!run) {
		throw new Error('This agent no longer runs on a Federation host. Send the message again.');
	}
	const controller = new AbortController();
	const result = (async (): Promise<HostedAgentTurnResult> => {
		try {
			const { images = [], ...turn } = request;
			const inlined = await inlineImages(images);
			// Checked here too: a message over the bounds would break the link, not come back refused.
			const admitted = admitTurnImages(inlined);
			const error = !admitted.ok
				? admitted.error
				: inlined.length < images.length
					? 'An attached image is no longer on this computer. Remove it and send again.'
					: undefined;
			if (!admitted.ok || error) {
				return { status: 'failed', started: false, error: error ?? 'The images were refused.' };
			}
			return await run({
				...turn,
				...(admitted.images.length ? { images: admitted.images } : {}),
				signal: controller.signal,
			});
		} catch (error) {
			return {
				status: 'failed',
				started: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			setTimeout(() => jobs.delete(turnId), KEEP_FINISHED_MS).unref?.();
		}
	})();
	jobs.set(turnId, { controller, result });
}

/** The turn's result, or `running` when it has none within one wait. */
export async function waitForHostedTurn(
	turnId: string,
	waitMs: number = WAIT_MS
): Promise<HostedTurnWait> {
	const job = jobs.get(turnId);
	if (!job) return { status: 'unknown' };
	let timer: ReturnType<typeof setTimeout> | undefined;
	const running = new Promise<HostedTurnWait>((resolve) => {
		timer = setTimeout(() => resolve({ status: 'running' }), waitMs);
	});
	try {
		return await Promise.race([job.result, running]);
	} finally {
		clearTimeout(timer);
	}
}

/** Stop a turn, on its host too. Answers whether this id names one. */
export function cancelHostedTurn(turnId: string): boolean {
	const job = jobs.get(turnId);
	job?.controller.abort();
	return !!job;
}
