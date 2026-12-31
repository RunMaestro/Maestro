/**
 * Live mode: one ongoing Realtime conversation in place of a routing question
 * per sentence (ADR-003). The facts its driver, its settings, the CLI and the
 * panel share: the models, what they cost, and the spending limit.
 */

export const LIVE_MODELS = ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'] as const;
export type LiveModel = (typeof LIVE_MODELS)[number];

export const DEFAULT_LIVE_MODE = false;
export const DEFAULT_LIVE_MODEL: LiveModel = 'gpt-realtime-2.1';

/** What a model cannot do, shown beside the choice. Measured in phase 0 of ADR-003. */
export const LIVE_MODEL_WARNINGS: Partial<Record<LiveModel, string>> = {
	'gpt-realtime-2.1-mini':
		'Mini does not know what you heard after an interruption (0 of 5 in our test).',
};

/** USD one session may spend before live mode ends itself. */
export const DEFAULT_LIVE_LIMIT_USD = 20;
export const MIN_LIVE_LIMIT_USD = 1;
export const MAX_LIVE_LIMIT_USD = 100;

/** What live mode runs with. Null in its place means live mode is off. */
export interface LiveModeConfig {
	model: LiveModel;
	limitUsd: number;
}

/** What a session's live conversation has used, for `voice status`. */
export interface LiveModeUsage extends LiveModeConfig {
	spentUsd: number;
	answers: number;
}

/** A stored model, or the default when it names none we offer. */
export function readLiveModel(value: unknown): LiveModel {
	return LIVE_MODELS.find((model) => model === value) ?? DEFAULT_LIVE_MODEL;
}

/** Clamp a stored limit. Anything malformed reads as the default. */
export function clampLiveLimitUsd(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LIVE_LIMIT_USD;
	return Math.min(MAX_LIVE_LIMIT_USD, Math.max(MIN_LIVE_LIMIT_USD, value));
}

/** Tokens one response was billed for. `cached` is the part of `input` billed at the cached rate. */
export interface LiveTokens {
	input: number;
	cached: number;
	output: number;
}

/** USD per million TEXT tokens, read on 2026-12-31. Audio is priced apart and is not sent yet. */
const TEXT_PRICES: Record<LiveModel, LiveTokens> = {
	'gpt-realtime-2.1': { input: 4, cached: 0.4, output: 24 },
	'gpt-realtime-2.1-mini': { input: 0.6, cached: 0.06, output: 2.4 },
};

/** What a text-only response cost, in USD. */
export function liveTextCostUsd(model: LiveModel, tokens: LiveTokens): number {
	const price = TEXT_PRICES[model];
	return (
		((tokens.input - tokens.cached) * price.input +
			tokens.cached * price.cached +
			tokens.output * price.output) /
		1_000_000
	);
}

/** Said when a session has spent its limit. Live mode never ends in silence. */
export function liveLimitNotice(limitUsd: number): string {
	return `Live mode has used its $${limitUsd} for this session, so I'm back to commands.`;
}
