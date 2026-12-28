/**
 * The borrowing side of the Maestro Pool: which of the user's machines runs a
 * local model for this one.
 *
 * Every service that runs a catalog model (text, embeddings, classifiers, speech)
 * hands its call to `runLocalInference()`. That is the one place the choice is
 * made, so no task, feature or plugin opts in and none can be left out.
 *
 * The rule, in order:
 * 1. Plugged in with the model downloaded: this computer runs it.
 * 2. Otherwise the best plugged-in member with the same file runs it (one that
 *    has it loaded first). A member that refuses or drops out sends the job to
 *    the next one.
 * 3. With no member left, this computer runs it if it has the model, on battery
 *    or not. Work that can wait is held instead.
 * 4. Otherwise the call fails and says why. No other model and no cloud is tried.
 *
 * With no member added, a call goes straight to this computer and nothing is asked.
 *
 * Members are reached through `pool-connections.ts`. The services import this
 * file, so this file must not import one of them.
 */

import { randomUUID } from 'crypto';
import {
	offeredPoolModel,
	parsePoolJobReply,
	parsePoolOffer,
	POOL_JOB_TIMEOUT_MS,
	POOL_NAME,
	poolMemberState,
	poolWorkFits,
	rankPoolMembers,
	type PoolJob,
	type PoolJobReply,
	type PoolMemberAnswer,
	type PoolMemberReport,
	type PoolModelReport,
	type PoolOutput,
	type PoolReport,
	type PoolWork,
} from '../../../shared/local-models/pool';
import { formatNameList } from '../../../shared/formatters';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { getLocalModel } from '../../../shared/local-models/model-catalog';
import { isOnBattery } from '../../power-source';
import { getSshRemoteById } from '../../stores/getters';
import { logger } from '../../utils/logger';
import { createTtlPromiseCache } from '../../utils/ttl-promise-cache';
import {
	heldOnBatteryError,
	holdsBackgroundWorkOnBattery,
	isLocalWorkHeldOnBattery,
} from '../battery-hold';
import {
	isLocalModelCancelled,
	LocalModelError,
	localModelCancelledError,
	throwIfLocalModelCancelled,
} from '../errors';
import { isInstalled } from '../model-store';
import { runtimeSetupLocation } from '../runtime/runtime-consumers';
import { ownModelId, type LocalModelSource } from '../sources';
import { closePoolConnections, withPoolClient } from './pool-connections';
import { installedPoolModels, poolModel, type PoolModel } from './pool-models';
import { readPoolSettings } from './pool-settings';

const LOG_CONTEXT = '[MaestroPool]';

/** An offer is a small read; a member that cannot answer in this time is treated as offline. */
const OFFER_TIMEOUT_MS = 5_000;
/**
 * How long a call that can run here waits to hear from a member. Someone may be
 * waiting on it, so a computer that is asleep must not hold it up. The question
 * goes on, and its answer serves the next call.
 */
const OFFER_PATIENCE_MS = 1_000;
/** A member that unplugs inside this window refuses the job itself, so a stale offer is safe. */
const OFFER_TTL_MS = 15_000;

const offers = createTtlPromiseCache<PoolMemberAnswer>(
	OFFER_TTL_MS,
	(answer) => answer.kind !== 'offline',
	{ failureTtlMs: OFFER_TTL_MS }
);

interface PoolMember {
	remoteId: string;
	name: string;
	answer: PoolMemberAnswer;
}

/** One member's offer. Never rejects: a member that cannot be reached is offline. */
async function askOffer(remoteId: string): Promise<PoolMemberAnswer> {
	try {
		return await withPoolClient(remoteId, async (client) => {
			if (!client.inference) return { kind: 'unsupported' };
			const reply = await client.inference.offer({ timeoutMs: OFFER_TIMEOUT_MS });
			if (!reply.ok) {
				return reply.error.code === 'unsupported'
					? { kind: 'unsupported' }
					: { kind: 'offline', message: reply.error.message };
			}
			const offer = parsePoolOffer(reply.value);
			return offer ? { kind: 'offer', offer } : { kind: 'unsupported' };
		});
	} catch (error) {
		return { kind: 'offline', message: error instanceof Error ? error.message : String(error) };
	}
}

/** An offer, or "not heard from yet" once `patienceMs` is up. The question itself goes on. */
async function offerWithin(
	offer: Promise<PoolMemberAnswer>,
	patienceMs: number | undefined
): Promise<PoolMemberAnswer> {
	if (patienceMs === undefined) return offer;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<PoolMemberAnswer>((resolve) => {
		timer = setTimeout(() => resolve({ kind: 'offline', message: 'No answer yet.' }), patienceMs);
	});
	try {
		return await Promise.race([offer, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Every member the user added, with what it says it can do. */
async function readMembers({
	fresh = false,
	patienceMs,
}: { fresh?: boolean; patienceMs?: number } = {}): Promise<PoolMember[]> {
	const { members } = await readPoolSettings();
	// A machine taken out of the pool gives its connection back at the next look.
	closePoolConnections(members);
	if (fresh) offers.clear();
	return Promise.all(
		members.map(async (remoteId) => ({
			remoteId,
			name: getSshRemoteById(remoteId)?.name || remoteId,
			answer: await offerWithin(
				offers.get(remoteId, () => askOffer(remoteId)),
				patienceMs
			),
		}))
	);
}

/** Send one job and wait for its answer. Throws only when the caller cancelled. */
async function runOnMember(
	remoteId: string,
	job: PoolJob,
	signal: AbortSignal | undefined,
	consumerId: string
): Promise<PoolJobReply> {
	throwIfLocalModelCancelled(signal, consumerId);
	try {
		return await withPoolClient(remoteId, (client, moved) =>
			sendJob(client, job, signal ? AbortSignal.any([signal, moved]) : moved, consumerId)
		);
	} catch (error) {
		if (isLocalModelCancelled(error)) throw error;
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, refusal: 'failed', message };
	}
}

async function sendJob(
	client: MaestroClient,
	job: PoolJob,
	signal: AbortSignal,
	consumerId: string
): Promise<PoolJobReply> {
	const api = client.inference;
	if (!api) return { ok: false, refusal: 'failed', message: 'It has no pool support.' };
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(localModelCancelledError(consumerId));
		signal.addEventListener('abort', onAbort, { once: true });
	});
	try {
		throwIfLocalModelCancelled(signal, consumerId);
		const reply = await Promise.race([api.run(job, { timeoutMs: POOL_JOB_TIMEOUT_MS }), aborted]);
		if (reply.ok) return parsePoolJobReply(reply.value);
		// It may still be working on the job, which is about to run somewhere else.
		void api.cancel(job.jobId);
		return { ok: false, refusal: 'failed', message: reply.error.message };
	} catch (error) {
		void api.cancel(job.jobId);
		throw error;
	} finally {
		if (onAbort) signal.removeEventListener('abort', onAbort);
	}
}

/** Why no member can run `model`, in one sentence. */
function noMemberReason(members: readonly PoolMember[], model: PoolModel): string {
	if (members.length === 0) return 'No other machine is in the pool.';
	const why = members.map((member) => {
		const state = poolMemberState(member.answer);
		if (state === 'ready' || state === 'busy') {
			return offeredPoolModel(member.answer, model)
				? `${member.name} is busy`
				: `${member.name} does not have ${model.name}`;
		}
		if (state === 'on-battery') return `${member.name} is on battery`;
		if (state === 'not-sharing') return `${member.name} does not share its models`;
		if (state === 'unsupported') return `${member.name} runs a Maestro with no pool support`;
		return `${member.name} is not connected`;
	});
	return `${formatNameList(why)}.`;
}

/** One call to a catalog model, in the two forms the pool needs: run it, or send it. */
export interface LocalInference<T> {
	modelId: string;
	/** Who the error names when nothing can run it. */
	consumerId: string;
	/** Run it on this computer. */
	runHere: () => Promise<T>;
	/** The same call as another computer is sent it. Built only when one can take it. */
	work: () => PoolWork;
	/** Read that computer's answer. Null when it is not an answer to this call. */
	read: (output: PoolOutput) => T | null;
	signal?: AbortSignal;
	/** The caller tries again later, so on battery it waits for power rather than run here. */
	waitsForPower?: boolean;
	/** Told the member that ran it. Not called when this computer did. */
	onMember?: (name: string) => void;
}

/** Run one call to a local model on whichever of the user's machines should run it. */
export async function runLocalInference<T>(call: LocalInference<T>): Promise<T> {
	const model = poolModel(call.modelId);
	if (!model || (await readPoolSettings()).members.length === 0) return call.runHere();
	const here = await isInstalled(model.id);
	if (here && !isOnBattery()) return call.runHere();

	// A call that can run here, now, does not wait long for a computer that may be asleep.
	const members = await readMembers(
		here && !call.waitsForPower ? { patienceMs: OFFER_PATIENCE_MS } : {}
	);
	const able = rankPoolMembers(members, model);
	const work = able.length > 0 ? call.work() : null;
	const failures: string[] = [];
	if (work && !poolWorkFits(work)) failures.push('The request is too large to send.');
	else if (work) {
		for (const member of able) {
			const reply = await runOnMember(
				member.remoteId,
				{ jobId: randomUUID(), model: model.id, digest: model.digest, work },
				call.signal,
				call.consumerId
			);
			const value = reply.ok ? call.read(reply.output) : null;
			if (value !== null) {
				logger.info(`${member.name} ran ${model.id} for this computer`, LOG_CONTEXT);
				call.onMember?.(member.name);
				return value;
			}
			const why = reply.ok ? 'It sent no usable answer.' : reply.message;
			failures.push(`${member.name}: ${why}`);
			logger.warn(`${member.name} did not run ${model.id}: ${why}`, LOG_CONTEXT);
			// What it offered no longer holds, so the next call asks it again.
			offers.forget(member.remoteId);
		}
	}
	throwIfLocalModelCancelled(call.signal, call.consumerId);
	if (here) {
		if (call.waitsForPower && isOnBattery() && holdsBackgroundWorkOnBattery()) {
			throw heldOnBatteryError(call.consumerId);
		}
		return call.runHere();
	}
	const entry = getLocalModel(model.id);
	throw new LocalModelError(
		`${model.name} is not downloaded here, and no computer in the ${POOL_NAME} could run it. ${
			failures.length > 0 ? failures.join(' ') : noMemberReason(members, model)
		}`,
		{
			code: failures.length > 0 ? 'generation-failed' : 'model-not-installed',
			recovery: entry ? `Download it in ${runtimeSetupLocation(entry.runtime)}.` : 'Try again.',
			consumerId: call.consumerId,
		}
	);
}

/**
 * Whether background work on `source` waits for power now: it would drain this
 * battery, and no plugged-in member can take it.
 */
export async function isHeldOnBattery(source: LocalModelSource): Promise<boolean> {
	if (!isLocalWorkHeldOnBattery(source)) return false;
	const modelId = ownModelId(source);
	const model = modelId === null ? null : poolModel(modelId);
	return !model || rankPoolMembers(await readMembers(), model).length === 0;
}

/**
 * The members that hold a model and have power, by name, for readiness: a model
 * that is not downloaded here is ready while there is one. A busy member counts.
 */
export async function poolModelHolders(modelId: string): Promise<string[]> {
	const model = poolModel(modelId);
	if (!model) return [];
	return (await readMembers())
		.filter(
			({ answer }) =>
				offeredPoolModel(answer, model) !== null && poolMemberState(answer) !== 'on-battery'
		)
		.map(({ name }) => name);
}

/** Whether a model can run now, here or on a member. For a caller that must know before it calls. */
export async function canRunLocalModel(modelId: string): Promise<boolean> {
	return (await isInstalled(modelId)) || (await poolModelHolders(modelId)).length > 0;
}

/** Every model the pool can name: the ones here, and the ones members share that this catalog knows. */
function poolModels(here: readonly PoolModel[], members: readonly PoolMember[]): PoolModelReport[] {
	const models = new Map<string, PoolModelReport>(
		here.map(({ id, name, kind }) => [id, { id, name, kind, here: true, members: [] }])
	);
	for (const { name, answer } of members) {
		if (answer.kind !== 'offer') continue;
		for (const offered of answer.offer.models) {
			const known = poolModel(offered.id);
			if (!known || !offeredPoolModel(answer, known)) continue;
			const row = models.get(known.id) ?? {
				id: known.id,
				name: known.name,
				kind: known.kind,
				here: false,
				members: [],
			};
			row.members.push(name);
			models.set(known.id, row);
		}
	}
	return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function memberReport({ remoteId, name, answer }: PoolMember): PoolMemberReport {
	return {
		remoteId,
		name,
		state: poolMemberState(answer),
		...(answer.kind === 'offline' ? { detail: answer.message } : {}),
		models:
			answer.kind === 'offer'
				? answer.offer.models.flatMap((offered) => {
						const known = poolModel(offered.id);
						return known && offeredPoolModel(answer, known)
							? [{ id: known.id, name: known.name, loaded: offered.loaded }]
							: [];
					})
				: [],
	};
}

/** The pool as the Settings card and `maestro-cli models pool status` show it. Asks every member again. */
export async function getPoolReport(jobs: number): Promise<PoolReport> {
	const [settings, here, members] = await Promise.all([
		readPoolSettings(),
		installedPoolModels(),
		readMembers({ fresh: true }),
	]);
	return {
		share: settings.share,
		onBattery: isOnBattery(),
		holdOnBattery: holdsBackgroundWorkOnBattery(),
		jobs,
		members: members.map(memberReport),
		models: poolModels(here, members),
	};
}

/** Test seam: forget every cached offer. */
export function resetPoolOffersForTests(): void {
	offers.clear();
}
