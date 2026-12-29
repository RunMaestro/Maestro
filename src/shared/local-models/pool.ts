/**
 * Maestro Pool: the user's own desktops running each other's local models.
 *
 * The pool is not a source a task is assigned to. It is where a LOCAL model runs:
 * whatever runs a catalog model asks `runLocalInference()` (`pool-router.ts`),
 * which answers from this computer or from a member that has the same file. So a
 * new feature that uses a local model is on the pool with no code of its own.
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
import type { LocalModelKind } from './types';

/**
 * The pool's name in usage records: a run a member did is filed under it. An
 * assignment once named it too, and that spelling now reads as the plain local
 * model (`parseLocalModelAssignment`).
 */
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
export const POOL_RUN_REQUEST = 'pool_run';
export const POOL_RUN_RESULT = 'pool_run_result';
export const POOL_CANCEL_REQUEST = 'pool_cancel';
export const POOL_CANCEL_RESULT = 'pool_cancel_result';

/** How long one job may run: a cold load of a large model plus a long read. */
export const POOL_JOB_TIMEOUT_MS = 10 * 60_000;

/** How many jobs a machine takes at once: one running and one waiting for it. */
export const POOL_MAX_JOBS = 2;

/** The most text one job may carry (a prompt with its system prompt, or every text to embed), in characters. */
export const POOL_MAX_TEXT_CHARS = 1_000_000;

/** The longest clip one job may carry, in base64 characters: about 15 minutes of speech. */
export const POOL_MAX_AUDIO_CHARS = 40_000_000;

/** One model a member can run. */
export interface PoolOfferedModel {
	id: string;
	/** One hash over every file of the model, so two builds that share an id never count as the same model. */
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

/** One call to a local model, as it is sent to another machine. `kind` is the kind of model it needs. */
export type PoolWork =
	| {
			kind: 'text-gen';
			prompt: string;
			system?: string;
			maxTokens: number;
			temperature: number;
			jsonSchema?: Record<string, unknown>;
			contextTokens?: number;
	  }
	| { kind: 'embedding'; mode: 'query' | 'document'; texts: string[] }
	| { kind: 'classifier'; text: string }
	/** `audio` is a base64 16-bit mono WAV. */
	| { kind: 'stt'; audio: string; language?: string; vocabulary?: string[] };

/** What a {@link PoolWork} of the same kind answers. */
export type PoolOutput =
	| { kind: 'text-gen'; text: string; tokensIn?: number; tokensOut?: number }
	/** `vectors` is base64 little-endian float32, one row of `dimensions` numbers per text. */
	| { kind: 'embedding'; vectors: string; dimensions: number }
	| { kind: 'classifier'; label: string; score: number; flagged: boolean; chunks: number }
	| { kind: 'stt'; text: string };

/**
 * Whether the pool runs each kind of model. Every kind is listed, so a new one does
 * not compile until someone decides. `false` is for what cannot wait for a network:
 * the wake phrase and a spoken reply.
 */
const POOL_RUNS_KIND = {
	'text-gen': true,
	embedding: true,
	classifier: true,
	stt: true,
	'wake-word': false,
	tts: false,
} as const satisfies Record<LocalModelKind, boolean> & Record<PoolWork['kind'], true>;

/** Whether the pool runs this kind of model. */
export function poolRunsKind(kind: LocalModelKind): boolean {
	return POOL_RUNS_KIND[kind];
}

export interface PoolJob {
	/** Made by the caller, so it can cancel the job. */
	jobId: string;
	model: string;
	digest: string;
	work: PoolWork;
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
	| { ok: true; output: PoolOutput }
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

function isTextList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** Whether a call is small enough to send. One that is not runs on the machine that has it. */
export function poolWorkFits(work: PoolWork): boolean {
	switch (work.kind) {
		case 'text-gen':
			return work.prompt.length + (work.system?.length ?? 0) <= POOL_MAX_TEXT_CHARS;
		case 'embedding':
			return work.texts.reduce((sum, text) => sum + text.length, 0) <= POOL_MAX_TEXT_CHARS;
		case 'classifier':
			return work.text.length <= POOL_MAX_TEXT_CHARS;
		case 'stt':
			return work.audio.length <= POOL_MAX_AUDIO_CHARS;
	}
}

function parsePoolWork(value: unknown): PoolWork | null {
	const raw = asRecord(value);
	switch (raw?.kind) {
		case 'text-gen': {
			if (!isText(raw.prompt) || !isPositiveInteger(raw.maxTokens)) return null;
			if (raw.system !== undefined && typeof raw.system !== 'string') return null;
			const jsonSchema = raw.jsonSchema === undefined ? undefined : asRecord(raw.jsonSchema);
			if (jsonSchema === null) return null;
			if (raw.contextTokens !== undefined && !isPositiveInteger(raw.contextTokens)) return null;
			const temperature = raw.temperature ?? 0;
			if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0) {
				return null;
			}
			return {
				kind: 'text-gen',
				prompt: raw.prompt,
				...(raw.system ? { system: raw.system } : {}),
				maxTokens: raw.maxTokens,
				temperature,
				...(jsonSchema ? { jsonSchema } : {}),
				...(raw.contextTokens !== undefined ? { contextTokens: raw.contextTokens } : {}),
			};
		}
		case 'embedding':
			if (raw.mode !== 'query' && raw.mode !== 'document') return null;
			if (!isTextList(raw.texts) || raw.texts.length === 0) return null;
			return { kind: 'embedding', mode: raw.mode, texts: raw.texts };
		case 'classifier':
			return typeof raw.text === 'string' ? { kind: 'classifier', text: raw.text } : null;
		case 'stt':
			if (!isText(raw.audio)) return null;
			if (raw.language !== undefined && !isText(raw.language)) return null;
			if (raw.vocabulary !== undefined && !isTextList(raw.vocabulary)) return null;
			return {
				kind: 'stt',
				audio: raw.audio,
				...(raw.language ? { language: raw.language } : {}),
				...(raw.vocabulary ? { vocabulary: raw.vocabulary } : {}),
			};
		default:
			return null;
	}
}

/** A job another machine sent, read as untrusted input. Null when it cannot be run. */
export function parsePoolJob(value: unknown): PoolJob | null {
	const raw = asRecord(value);
	if (!raw || !isText(raw.jobId) || !isText(raw.model) || !isText(raw.digest)) return null;
	const work = parsePoolWork(raw.work);
	if (!work || !poolWorkFits(work)) return null;
	return { jobId: raw.jobId, model: raw.model, digest: raw.digest, work };
}

function parsePoolOutput(value: unknown): PoolOutput | null {
	const raw = asRecord(value);
	switch (raw?.kind) {
		case 'text-gen':
			if (typeof raw.text !== 'string') return null;
			return {
				kind: 'text-gen',
				text: raw.text,
				...(typeof raw.tokensIn === 'number' ? { tokensIn: raw.tokensIn } : {}),
				...(typeof raw.tokensOut === 'number' ? { tokensOut: raw.tokensOut } : {}),
			};
		case 'embedding':
			if (typeof raw.vectors !== 'string' || !isPositiveInteger(raw.dimensions)) return null;
			return { kind: 'embedding', vectors: raw.vectors, dimensions: raw.dimensions };
		case 'classifier': {
			const { label, score, flagged, chunks } = raw;
			if (!isText(label) || typeof flagged !== 'boolean' || !isPositiveInteger(chunks)) return null;
			if (typeof score !== 'number' || !(score >= 0 && score <= 1)) return null;
			return { kind: 'classifier', label, score, flagged, chunks };
		}
		case 'stt':
			return typeof raw.text === 'string' ? { kind: 'stt', text: raw.text } : null;
		default:
			return null;
	}
}

/** A member's answer to a job, read as untrusted input. */
export function parsePoolJobReply(value: unknown): PoolJobReply {
	const raw = asRecord(value);
	const output = raw?.ok === true ? parsePoolOutput(raw.output) : null;
	if (output) return { ok: true, output };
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
	kind: LocalModelKind;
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
