/**
 * Maestro Pool: the user's own desktops answering each other's background text
 * tasks with the SAME local model.
 *
 * The pool is a built-in endpoint (`maestro-pool`), the way the Maestro model
 * server is, so a task is assigned to it with the spelling every endpoint has
 * (`endpoint:maestro-pool:<catalog id>`). It is a source the user picks by name,
 * never a fallback: a task on a plain local model stays on this machine.
 *
 * Three rules hold everywhere:
 * - **Own machines only.** The members are SSH remotes the user added one by
 *   one, and a machine answers only a caller that holds its per-boot secret
 *   (which takes a login on that machine). A paired device is never a member.
 * - **The same model on every member**, by catalog id and file digest. The pool
 *   never swaps in another model and never reaches a cloud.
 * - **A machine on battery offers nothing**, and prefers a plugged-in member for
 *   its own work.
 *
 * Everything here is pure, so the renderer, the main process and the CLI agree.
 */

import { isPairedStationRemoteId } from '../executionTarget';

export const POOL_ENDPOINT_ID = 'maestro-pool';
export const POOL_NAME = 'Maestro Pool';

/** Whether a person's reference (an id or a name) means the pool. */
export function isPoolEndpointRef(ref: unknown): boolean {
	if (typeof ref !== 'string') return false;
	const needle = ref.trim().toLowerCase();
	return needle === POOL_ENDPOINT_ID || needle === POOL_NAME.toLowerCase();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Where {@link PoolSettings} are kept, in Maestro's data folder on each machine. */
export const POOL_SETTINGS_FILE = 'local-models-pool.json';

/** This machine's part in the pool. Kept beside its models, never in the synced settings file. */
export interface PoolSettings {
	/** Whether this computer answers for the user's other machines. */
	share: boolean;
	/** SSH remote ids this computer may ask, in the order they were added. */
	members: string[];
}

export const DEFAULT_POOL_SETTINGS: Readonly<PoolSettings> = Object.freeze({
	share: false,
	members: [],
});

/** Read the stored setting. Anything malformed reads as "not sharing, no members". */
export function parsePoolSettings(value: unknown): PoolSettings {
	const raw = asRecord(value);
	const members = Array.isArray(raw?.members) ? raw.members : [];
	return {
		share: raw?.share === true,
		members: [
			...new Set(
				members.filter(
					(id): id is string =>
						typeof id === 'string' && id.trim() !== '' && !isPairedStationRemoteId(id)
				)
			),
		],
	};
}

/** Add or drop one member. Dropping one that is not there changes nothing. */
export function withPoolMember(
	settings: PoolSettings,
	remoteId: string,
	included: boolean
): PoolSettings {
	const others = settings.members.filter((id) => id !== remoteId);
	return parsePoolSettings({
		...settings,
		members: included ? [...others, remoteId] : others,
	});
}

/** One change to {@link PoolSettings}, as the card and the CLI send it. */
export interface PoolSettingsChange {
	share?: boolean;
	member?: { remoteId: string; included: boolean };
}

/** Read a change that crossed a process boundary. Null when it changes nothing. */
export function parsePoolSettingsChange(value: unknown): PoolSettingsChange | null {
	const raw = asRecord(value);
	const member = asRecord(raw?.member);
	const change: PoolSettingsChange = {
		...(typeof raw?.share === 'boolean' ? { share: raw.share } : {}),
		...(typeof member?.remoteId === 'string' &&
		member.remoteId.trim() !== '' &&
		typeof member.included === 'boolean'
			? { member: { remoteId: member.remoteId, included: member.included } }
			: {}),
	};
	return Object.keys(change).length > 0 ? change : null;
}

// ---------------------------------------------------------------------------
// Wire: what one desktop asks another
// ---------------------------------------------------------------------------

export const POOL_OFFER_REQUEST = 'pool_offer';
export const POOL_OFFER_RESULT = 'pool_offer_result';
export const POOL_GENERATE_REQUEST = 'pool_generate';
export const POOL_GENERATE_RESULT = 'pool_generate_result';
export const POOL_CANCEL_REQUEST = 'pool_cancel';
export const POOL_CANCEL_RESULT = 'pool_cancel_result';

/** How long one job may run: a cold load of a large model plus a long read. */
export const POOL_JOB_TIMEOUT_MS = 10 * 60_000;

/** How many jobs a machine takes at once: one running and one waiting for it. */
export const POOL_MAX_JOBS = 2;

/** The largest prompt plus system prompt a member accepts, in characters. */
export const POOL_MAX_PROMPT_CHARS = 1_000_000;

/** One model a member can run. */
export interface PoolOfferedModel {
	id: string;
	/** SHA-256 of the model file, so two builds that share an id never count as the same model. */
	digest: string;
	/** Already in memory, so a job skips the cold load. */
	loaded: boolean;
}

/** What a machine says it can do right now. */
export interface PoolOffer {
	sharing: boolean;
	onBattery: boolean;
	/** Taking no job now: its owner is waiting on a model, or its queue is full. */
	busy: boolean;
	/** Empty unless it is sharing. */
	models: PoolOfferedModel[];
}

export interface PoolJob {
	/** Made by the caller, so it can cancel the job. */
	jobId: string;
	model: string;
	digest: string;
	prompt: string;
	system?: string;
	maxTokens: number;
	temperature: number;
	jsonSchema?: Record<string, unknown>;
	contextTokens?: number;
}

/** Why a member did not answer. Every one but `cancelled` sends the caller to the next member. */
export const POOL_REFUSALS = [
	'not-allowed',
	'not-sharing',
	'on-battery',
	'busy',
	'model-unavailable',
	'invalid',
	'failed',
	'cancelled',
] as const;

export type PoolRefusal = (typeof POOL_REFUSALS)[number];

export type PoolJobReply =
	| { ok: true; text: string; tokensIn?: number; tokensOut?: number }
	| { ok: false; refusal: PoolRefusal; message: string };

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function isText(value: unknown): value is string {
	return typeof value === 'string' && value !== '';
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Another machine's offer, read as untrusted input. Null when it is not one. */
export function parsePoolOffer(value: unknown): PoolOffer | null {
	const raw = asRecord(value);
	if (!raw || typeof raw.sharing !== 'boolean' || !Array.isArray(raw.models)) return null;
	const models: PoolOfferedModel[] = [];
	for (const entry of raw.models) {
		const model = asRecord(entry);
		if (!model || !isText(model.id) || !isText(model.digest)) continue;
		models.push({ id: model.id, digest: model.digest, loaded: model.loaded === true });
	}
	return {
		sharing: raw.sharing,
		onBattery: raw.onBattery === true,
		busy: raw.busy === true,
		models,
	};
}

/** A job another machine sent, read as untrusted input. Null when it cannot be run. */
export function parsePoolJob(value: unknown): PoolJob | null {
	const raw = asRecord(value);
	if (!raw || !isText(raw.jobId) || !isText(raw.model) || !isText(raw.digest)) return null;
	if (!isText(raw.prompt) || !isPositiveInteger(raw.maxTokens)) return null;
	if (raw.system !== undefined && typeof raw.system !== 'string') return null;
	const system = raw.system as string | undefined;
	if (raw.prompt.length + (system?.length ?? 0) > POOL_MAX_PROMPT_CHARS) return null;
	const jsonSchema = raw.jsonSchema === undefined ? undefined : asRecord(raw.jsonSchema);
	if (jsonSchema === null) return null;
	if (raw.contextTokens !== undefined && !isPositiveInteger(raw.contextTokens)) return null;
	const temperature = raw.temperature ?? 0;
	if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0) {
		return null;
	}
	return {
		jobId: raw.jobId,
		model: raw.model,
		digest: raw.digest,
		prompt: raw.prompt,
		...(system ? { system } : {}),
		maxTokens: raw.maxTokens,
		temperature,
		...(jsonSchema ? { jsonSchema } : {}),
		...(raw.contextTokens !== undefined ? { contextTokens: raw.contextTokens as number } : {}),
	};
}

/** A member's answer to a job, read as untrusted input. */
export function parsePoolJobReply(value: unknown): PoolJobReply {
	const raw = asRecord(value);
	if (raw?.ok === true && typeof raw.text === 'string') {
		return {
			ok: true,
			text: raw.text,
			...(typeof raw.tokensIn === 'number' ? { tokensIn: raw.tokensIn } : {}),
			...(typeof raw.tokensOut === 'number' ? { tokensOut: raw.tokensOut } : {}),
		};
	}
	const refusal = POOL_REFUSALS.find((candidate) => candidate === raw?.refusal) ?? 'failed';
	return {
		ok: false,
		refusal,
		message: isText(raw?.message) ? raw.message : 'It sent no usable answer.',
	};
}

// ---------------------------------------------------------------------------
// Which member runs a job
// ---------------------------------------------------------------------------

/** What this machine knows about one member. */
export type PoolMemberAnswer =
	| { kind: 'offer'; offer: PoolOffer }
	/** Not connected, or it did not answer. */
	| { kind: 'offline'; message: string }
	/** Its Maestro has no pool: an older build, or a headless host. */
	| { kind: 'unsupported' };

export type PoolMemberState =
	| 'ready'
	| 'busy'
	| 'on-battery'
	| 'not-sharing'
	| 'offline'
	| 'unsupported';

export const POOL_MEMBER_STATE_LABELS: Readonly<Record<PoolMemberState, string>> = Object.freeze({
	ready: 'Ready',
	busy: 'Busy',
	'on-battery': 'On battery',
	'not-sharing': 'Not sharing',
	offline: 'Not connected',
	unsupported: 'No pool support',
});

export function poolMemberState(answer: PoolMemberAnswer): PoolMemberState {
	if (answer.kind !== 'offer') return answer.kind;
	if (!answer.offer.sharing) return 'not-sharing';
	if (answer.offer.onBattery) return 'on-battery';
	return answer.offer.busy ? 'busy' : 'ready';
}

/** The model as a member offers it, or null when it has no copy of the same file. */
export function offeredPoolModel(
	answer: PoolMemberAnswer,
	model: { id: string; digest: string }
): PoolOfferedModel | null {
	if (answer.kind !== 'offer' || !answer.offer.sharing) return null;
	return (
		answer.offer.models.find(
			(offered) => offered.id === model.id && offered.digest === model.digest
		) ?? null
	);
}

/**
 * The members that can run a model now, best first: one that already has it
 * loaded, then the user's own order. A member on battery, busy, or without the
 * same file is not in the list.
 */
export function rankPoolMembers<T extends { answer: PoolMemberAnswer }>(
	members: readonly T[],
	model: { id: string; digest: string }
): T[] {
	const able = members.flatMap((member) => {
		const offered =
			poolMemberState(member.answer) === 'ready' ? offeredPoolModel(member.answer, model) : null;
		return offered ? [{ member, loaded: offered.loaded }] : [];
	});
	return able.sort((a, b) => Number(b.loaded) - Number(a.loaded)).map(({ member }) => member);
}

// ---------------------------------------------------------------------------
// The report every surface reads
// ---------------------------------------------------------------------------

export interface PoolMemberReport {
	remoteId: string;
	/** The SSH remote's name, or its id when the remote was deleted. */
	name: string;
	state: PoolMemberState;
	/** Why, for a member that is offline. */
	detail?: string;
	/** Models it shares that this machine's catalog also knows. */
	models: { id: string; name: string; loaded: boolean }[];
}

export interface PoolModelReport {
	id: string;
	name: string;
	/** Downloaded on this machine. */
	here: boolean;
	/** Names of the members that hold the same file. */
	members: string[];
}

/** `localModels:pool:report` and `maestro-cli models pool status`. */
export interface PoolReport {
	share: boolean;
	/** Whether this machine runs on battery now, which stops its offers. */
	onBattery: boolean;
	/** The `localModelsHoldOnBattery` setting. */
	holdOnBattery: boolean;
	/** Jobs this machine is running for others now. */
	jobs: number;
	members: PoolMemberReport[];
	models: PoolModelReport[];
}
