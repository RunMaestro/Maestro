import {
	CUE_CHAIN_DEPTH_BOUNDS,
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	DEFAULT_CUE_SETTINGS,
	MAX_CUE_CONCURRENT_COMMANDS,
	type CueSettings,
} from '../../../../../../shared/cue';

export type CueBoundaryNumberKey =
	| 'max_global_concurrent'
	| 'max_runs_per_hour'
	| 'max_chain_depth'
	| 'max_chain_runs'
	| 'circuit_breaker_failures'
	| 'circuit_breaker_cooldown_minutes'
	| 'max_cost_usd_per_day'
	| 'max_tokens_per_day'
	| 'susfactor_threshold'
	| 'susfactor_max_chars';

export type CueBoundaryStringMap = Record<CueBoundaryNumberKey, string>;

export const CUE_BOUNDARY_NUMBER_KEYS: readonly CueBoundaryNumberKey[] = [
	'max_global_concurrent',
	'max_runs_per_hour',
	'max_chain_depth',
	'max_chain_runs',
	'circuit_breaker_failures',
	'circuit_breaker_cooldown_minutes',
	'max_cost_usd_per_day',
	'max_tokens_per_day',
	'susfactor_threshold',
	'susfactor_max_chars',
] as const;

export function mergeCueSettings(settings: Partial<CueSettings> | null | undefined): CueSettings {
	return {
		...DEFAULT_CUE_SETTINGS,
		...(settings && Object.keys(settings).length > 0 ? settings : {}),
	};
}

export function parseTimeoutMinutesInput(value: string): number {
	const { minAllowed, maxAllowed, defaultValue } = CUE_TIMEOUT_MINUTES_BOUNDS;
	return Math.min(maxAllowed, Math.max(minAllowed, parseInt(value, 10) || defaultValue));
}

export function parseMaxConcurrentInput(value: string): number {
	const { minAllowed, maxAllowed } = CUE_MAX_CONCURRENT_BOUNDS;
	return Math.min(maxAllowed, Math.max(minAllowed, parseInt(value, 10) || 1));
}

/**
 * The command-lane field's value as it should be saved: `0` for an empty
 * field (an explicit "off" that `saveSettings` turns into a cleared key in
 * every cue.yaml), a clamped 1..10 cap for a number, or `null` while the text
 * is not a number yet (leave the saved value alone).
 */
export function parseCommandLaneInput(value: string): number | null {
	if (value.trim() === '') return 0;
	const parsed = parseInt(value, 10);
	if (Number.isNaN(parsed)) return null;
	return Math.min(MAX_CUE_CONCURRENT_COMMANDS, Math.max(0, parsed));
}

/** The command-lane field's text for a saved value: empty when the lane is off. */
export function commandLaneInputText(
	settings: Pick<CueSettings, 'max_concurrent_commands'>
): string {
	const cap = settings.max_concurrent_commands;
	return cap === undefined || cap === 0 ? '' : String(cap);
}

export function parseQueueSizeInput(value: string): number | null {
	const parsed = value === '' ? 0 : parseInt(value, 10);
	if (Number.isNaN(parsed)) return null;
	return Math.min(
		CUE_QUEUE_SIZE_BOUNDS.maxAllowed,
		Math.max(CUE_QUEUE_SIZE_BOUNDS.minAllowed, parsed)
	);
}

export interface BoundaryNumericSpec {
	min: number;
	max: number;
	integer: boolean;
}

/** Bounds of an integer setting the policy registry owns. */
function registryIntegerSpec(bounds: {
	minAllowed: number;
	maxAllowed: number;
}): BoundaryNumericSpec {
	return { min: bounds.minAllowed, max: bounds.maxAllowed, integer: true };
}

/**
 * The input bounds of each boundary setting. Knobs the policy registry guards
 * take its numbers, so the Settings inputs, the cue.yaml validator, and the
 * policy agree.
 */
export const BOUNDARY_NUMERIC_SPECS: Record<CueBoundaryNumberKey, BoundaryNumericSpec> = {
	max_global_concurrent: registryIntegerSpec(CUE_GLOBAL_CONCURRENCY_BOUNDS),
	max_runs_per_hour: { min: 1, max: 10_000, integer: true },
	max_chain_depth: registryIntegerSpec(CUE_CHAIN_DEPTH_BOUNDS),
	max_chain_runs: registryIntegerSpec(CUE_CHAIN_RUNS_BOUNDS),
	circuit_breaker_failures: { min: 1, max: 100, integer: true },
	circuit_breaker_cooldown_minutes: registryIntegerSpec(CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS),
	max_cost_usd_per_day: { min: 0.01, max: 100_000, integer: false },
	max_tokens_per_day: { min: 1_000, max: 1_000_000_000, integer: true },
	susfactor_threshold: { min: 0.01, max: 1, integer: false },
	susfactor_max_chars: { min: 1_000, max: 100_000, integer: true },
};

/**
 * Parse an optional boundary numeric field:
 * - `'clear'` when the input is blank (inherit preset/default)
 * - `'invalid'` while the user is mid-typing a non-number or out-of-range partial
 * - a clamped number when valid
 */
export function parseBoundaryNumberInput(
	key: CueBoundaryNumberKey,
	value: string
): number | 'clear' | 'invalid' {
	const trimmed = value.trim();
	if (trimmed === '') return 'clear';
	const spec = BOUNDARY_NUMERIC_SPECS[key];
	const parsed = spec.integer ? Number.parseInt(trimmed, 10) : Number.parseFloat(trimmed);
	if (!Number.isFinite(parsed)) return 'invalid';
	if (spec.integer && !/^-?\d+$/.test(trimmed)) return 'invalid';
	if (parsed < spec.min) return 'invalid';
	return Math.min(spec.max, parsed);
}

/** Build the text-input map for optional boundary settings. */
export function boundaryNumberStringsFromSettings(settings: CueSettings): CueBoundaryStringMap {
	return {
		max_global_concurrent:
			settings.max_global_concurrent !== undefined ? String(settings.max_global_concurrent) : '',
		max_runs_per_hour:
			settings.max_runs_per_hour !== undefined ? String(settings.max_runs_per_hour) : '',
		max_chain_depth: settings.max_chain_depth !== undefined ? String(settings.max_chain_depth) : '',
		max_chain_runs: settings.max_chain_runs !== undefined ? String(settings.max_chain_runs) : '',
		circuit_breaker_failures:
			settings.circuit_breaker_failures !== undefined
				? String(settings.circuit_breaker_failures)
				: '',
		circuit_breaker_cooldown_minutes:
			settings.circuit_breaker_cooldown_minutes !== undefined
				? String(settings.circuit_breaker_cooldown_minutes)
				: '',
		max_cost_usd_per_day:
			settings.max_cost_usd_per_day !== undefined ? String(settings.max_cost_usd_per_day) : '',
		max_tokens_per_day:
			settings.max_tokens_per_day !== undefined ? String(settings.max_tokens_per_day) : '',
		susfactor_threshold:
			settings.susfactor_threshold !== undefined &&
			settings.susfactor_threshold !== DEFAULT_CUE_SETTINGS.susfactor_threshold
				? String(settings.susfactor_threshold)
				: '',
		susfactor_max_chars:
			settings.susfactor_max_chars !== undefined ? String(settings.susfactor_max_chars) : '',
	};
}

/** Count how many optional boundary overrides are actively customized. */
export function countCustomBoundaryLimits(settings: CueSettings): number {
	let count = 0;
	for (const key of CUE_BOUNDARY_NUMBER_KEYS) {
		if (key === 'susfactor_threshold') {
			if (
				settings.susfactor_threshold !== undefined &&
				settings.susfactor_threshold !== DEFAULT_CUE_SETTINGS.susfactor_threshold
			) {
				count += 1;
			}
		} else if (settings[key] !== undefined) {
			count += 1;
		}
	}
	return count;
}
