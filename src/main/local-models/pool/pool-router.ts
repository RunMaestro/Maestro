/**
 * The borrowing side of the Maestro Pool: which of the user's machines runs a
 * job this computer has.
 *
 * The rule, in order:
 * 1. Plugged in with the model downloaded: this computer runs it.
 * 2. Otherwise the best plugged-in member with the same file runs it (one that
 *    has it loaded first). A member that refuses or drops out sends the job to
 *    the next one.
 * 3. With no member left, this computer runs it if it has the model, on battery
 *    or not. Work that can wait was already held (`battery-hold.ts`).
 * 4. Otherwise the job fails and says why. No other model and no cloud is tried.
 *
 * Members are reached through `pool-connections.ts`. `endpoint-service` calls
 * into this file, so this file must not import it.
 */

import { randomUUID } from 'crypto';
import {
	offeredPoolModel,
	parsePoolJobReply,
	parsePoolOffer,
	POOL_ENDPOINT_ID,
	POOL_JOB_TIMEOUT_MS,
	POOL_NAME,
	parsePoolSettings,
	poolMemberState,
	rankPoolMembers,
	type PoolJob,
	type PoolJobReply,
	type PoolMemberAnswer,
	type PoolMemberReport,
	type PoolModelReport,
	type PoolReport,
	type PoolSettings,
} from '../../../shared/local-models/pool';
import { formatNameList } from '../../../shared/formatters';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { isOnBattery } from '../../power-source';
import { getSettingsStore, getSshRemoteById } from '../../stores/getters';
import { logger } from '../../utils/logger';
import { createTtlPromiseCache } from '../../utils/ttl-promise-cache';
import type { EndpointModelsResult } from '../endpoint-client';
import {
	LocalModelEndpointError,
	isLocalModelCancelled,
	localModelCancelledError,
	throwIfLocalModelCancelled,
	type LocalModelEndpointErrorKind,
} from '../errors';
import { isInstalled } from '../model-store';
import { closePoolConnections, withPoolClient } from './pool-connections';
import { installedPoolModels, poolModel, type PoolModel } from './pool-models';

const LOG_CONTEXT = '[MaestroPool]';
const CONSUMER_ID = 'local-models:pool';

/** An offer is a small read; a member that cannot answer in this time is treated as offline. */
const OFFER_TIMEOUT_MS = 5_000;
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

/** The text a job produced, wherever it ran. */
export interface PoolText {
	text: string;
	tokensIn?: number;
	tokensOut?: number;
}

function readSettings(): PoolSettings {
	return parsePoolSettings(getSettingsStore().get('localModelsPool'));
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

/** Every member the user added, with what it says it can do. */
async function readMembers({ fresh = false } = {}): Promise<PoolMember[]> {
	const { members } = readSettings();
	// A machine taken out of the pool gives its connection back at the next look.
	closePoolConnections(members);
	if (fresh) offers.clear();
	return Promise.all(
		members.map(async (remoteId) => ({
			remoteId,
			name: getSshRemoteById(remoteId)?.name || remoteId,
			answer: await offers.get(remoteId, () => askOffer(remoteId)),
		}))
	);
}

function poolError(message: string, kind: LocalModelEndpointErrorKind): LocalModelEndpointError {
	return new LocalModelEndpointError(message, {
		kind,
		endpointId: POOL_ENDPOINT_ID,
		endpointName: POOL_NAME,
		url: '',
	});
}

/** The refusal for a call the pool does not serve: it generates text and nothing else. */
export function poolUnsupported(what: string): LocalModelEndpointError {
	return poolError(
		`The ${POOL_NAME} runs background text tasks only, not ${what}. Assign a local model or another endpoint.`,
		'invalid'
	);
}

/** Send one job and wait for its answer. Throws only when the caller cancelled. */
async function runOnMember(
	remoteId: string,
	job: PoolJob,
	signal: AbortSignal | undefined
): Promise<PoolJobReply> {
	throwIfLocalModelCancelled(signal, CONSUMER_ID);
	try {
		return await withPoolClient(remoteId, (client) => sendJob(client, job, signal));
	} catch (error) {
		if (isLocalModelCancelled(error)) throw error;
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, refusal: 'failed', message };
	}
}

async function sendJob(
	client: MaestroClient,
	job: PoolJob,
	signal: AbortSignal | undefined
): Promise<PoolJobReply> {
	const api = client.inference;
	if (!api) return { ok: false, refusal: 'failed', message: 'It has no pool support.' };
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(localModelCancelledError(CONSUMER_ID));
		signal?.addEventListener('abort', onAbort, { once: true });
	});
	try {
		throwIfLocalModelCancelled(signal, CONSUMER_ID);
		const reply = await Promise.race([
			api.generate(job, { timeoutMs: POOL_JOB_TIMEOUT_MS }),
			aborted,
		]);
		if (reply.ok) return parsePoolJobReply(reply.value);
		// It may still be working on the job, which is about to run somewhere else.
		void api.cancel(job.jobId);
		return { ok: false, refusal: 'failed', message: reply.error.message };
	} catch (error) {
		void api.cancel(job.jobId);
		throw error;
	} finally {
		if (onAbort) signal?.removeEventListener('abort', onAbort);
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

/**
 * Run one text job on the pool. `runLocal` runs it on this computer with the
 * same model; `text-gen.ts` passes it in, which keeps that file free of a cycle.
 */
export async function runOnPool<T extends PoolText>(
	request: Omit<PoolJob, 'jobId' | 'digest'> & { signal?: AbortSignal },
	runLocal: () => Promise<T>
): Promise<T | PoolText> {
	const { signal, ...work } = request;
	const model = poolModel(work.model);
	if (!model) {
		throw poolError(`"${work.model}" is not a text model in this build's catalog.`, 'invalid');
	}
	const here = await isInstalled(model.id);
	if (here && !isOnBattery()) return runLocal();

	const members = await readMembers();
	const failures: string[] = [];
	for (const member of rankPoolMembers(members, model)) {
		const reply = await runOnMember(
			member.remoteId,
			{ ...work, jobId: randomUUID(), digest: model.digest },
			signal
		);
		if (reply.ok) {
			logger.info(`${member.name} ran a pool job on ${model.id}`, LOG_CONTEXT);
			const { ok: _ok, ...text } = reply;
			return text;
		}
		failures.push(`${member.name}: ${reply.message}`);
		logger.warn(
			`${member.name} did not run a pool job on ${model.id}: ${reply.message}`,
			LOG_CONTEXT
		);
	}
	throwIfLocalModelCancelled(signal, CONSUMER_ID);
	if (here) return runLocal();
	throw poolError(
		`No machine in the ${POOL_NAME} could run ${model.name}. ${
			failures.length > 0 ? failures.join(' ') : noMemberReason(members, model)
		}`,
		failures.length > 0 ? 'http' : 'network'
	);
}

/** Whether a plugged-in member can take work on this model now. */
export async function poolMemberCanRun(modelId: string): Promise<boolean> {
	const model = poolModel(modelId);
	return model !== null && rankPoolMembers(await readMembers(), model).length > 0;
}

/** Whether the pool can run a model at all, for readiness. A member that is busy still counts. */
export async function poolModelReadiness(
	modelId: string
): Promise<{ ok: true; detail: string } | { ok: false; known: boolean; message: string }> {
	const model = poolModel(modelId);
	if (!model) {
		return {
			ok: false,
			known: false,
			message: `The ${POOL_NAME} does not serve "${modelId}": it serves the Library's text models.`,
		};
	}
	const [here, members] = await Promise.all([isInstalled(model.id), readMembers()]);
	const holders = members
		.filter(
			({ answer }) =>
				offeredPoolModel(answer, model) !== null && poolMemberState(answer) !== 'on-battery'
		)
		.map(({ name }) => name);
	if (here) {
		return {
			ok: true,
			detail:
				holders.length > 0
					? `Runs ${model.name} here, or on ${formatNameList(holders, 'or')} while this computer is on battery.`
					: `Runs ${model.name} here. ${noMemberReason(members, model)}`,
		};
	}
	if (holders.length > 0) {
		return { ok: true, detail: `Runs ${model.name} on ${formatNameList(holders, 'or')}.` };
	}
	return {
		ok: false,
		known: true,
		message: `No machine in the ${POOL_NAME} can run ${model.name} now. ${noMemberReason(members, model)}`,
	};
}

/** Every model the pool can name: the ones here, and the ones members share that this catalog knows. */
function poolModels(here: readonly PoolModel[], members: readonly PoolMember[]): PoolModelReport[] {
	const models = new Map<string, PoolModelReport>(
		here.map(({ id, name }) => [id, { id, name, here: true, members: [] }])
	);
	for (const { name, answer } of members) {
		if (answer.kind !== 'offer') continue;
		for (const offered of answer.offer.models) {
			const known = poolModel(offered.id);
			if (!known || !offeredPoolModel(answer, known)) continue;
			const row = models.get(known.id) ?? {
				id: known.id,
				name: known.name,
				here: false,
				members: [],
			};
			row.members.push(name);
			models.set(known.id, row);
		}
	}
	return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The models a task can be assigned on the pool, as an endpoint lists them. */
export async function listPoolModels(): Promise<EndpointModelsResult> {
	const [here, members] = await Promise.all([installedPoolModels(), readMembers()]);
	return { ok: true, models: poolModels(here, members).map(({ id }) => ({ id })) };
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
	const settings = readSettings();
	const [here, members] = await Promise.all([installedPoolModels(), readMembers({ fresh: true })]);
	return {
		share: settings.share,
		onBattery: isOnBattery(),
		holdOnBattery: getSettingsStore().get('localModelsHoldOnBattery', true) !== false,
		jobs,
		members: members.map(memberReport),
		models: poolModels(here, members),
	};
}

/** Test seam: forget every cached offer. */
export function resetPoolOffersForTests(): void {
	offers.clear();
}
