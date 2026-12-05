/**
 * `maestro-cli cue settings get|set` - read and update global Cue settings
 * (`settings:` block across participating `.maestro/cue.yaml` files).
 *
 * Uses the running desktop app's WebSocket bridge (`cue_settings_get` /
 * `cue_settings_set`, backed by `CueEngine.getSettings()` / `saveSettings()`)
 * when available and no `--data-dir` is supplied. Falls back to reading/writing
 * the same YAML `settings:` block atomically under `withCueYamlLock` when
 * running offline or with `--data-dir`. Every write is CP1 policy-gated via
 * `enforceConfigPolicyWithInlineFlags()` and exits with `ExitCode.PolicyBlocked`
 * (6) when blocked.
 */

import * as yaml from 'js-yaml';
import {
	DEFAULT_CUE_SETTINGS,
	withoutPerRootCueSettings,
	type CueSettings,
} from '../../shared/cue/contracts';
import type { CueSusFactorFailMode } from '../../shared/cue/policy-contracts';
import { readCueConfigFile, writeCueConfigFile } from '../../main/cue/config/cue-config-repository';
import { validateSettings } from '../../main/cue/config/cue-config-validator';
import { withCueYamlLocks } from '../../main/cue/config/cue-yaml-lock';
import { loadCueConfigDetailed } from '../../main/cue/cue-yaml-loader';
import { ExitCode } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { MaestroNotRunningError, withMaestroClient } from '../services/maestro-client';
import { readLiveSessions } from '../services/storage';
import {
	enforceConfigPolicyWithInlineFlags,
	reportPolicyErrorAndExit,
	shouldUseDesktopPolicyBridge,
	type InlineCuePolicyOptions,
} from '../services/cue-policy-cli';

const WS_TIMEOUT_MS = 15_000;
const VALID_TIMEOUT_ON_FAIL = new Set(['break', 'continue']);
const VALID_SUSFACTOR_FAIL_MODES = new Set<CueSusFactorFailMode>(['open', 'closed', 'escalate']);

export interface CueSettingsGetOptions {
	dataDir?: string;
	json?: boolean;
}

export interface CueSettingsSetOptions extends InlineCuePolicyOptions {
	timeoutMinutes?: string;
	timeoutOnFail?: string;
	maxConcurrent?: string;
	queueSize?: string;
	maxGlobalConcurrent?: string;
	maxChainDepth?: string;
	maxChainRuns?: string;
	maxRunsPerHour?: string;
	circuitBreakerFailures?: string;
	circuitBreakerCooldownMinutes?: string;
	maxCostUsdPerDay?: string;
	maxTokensPerDay?: string;
	susfactorEnabled?: string;
	susfactorThreshold?: string;
	susfactorFailMode?: string;
	susfactorMaxChars?: string;
}

function failUsage(message: string, options: { json?: boolean }): never {
	if (options.json) {
		console.log(JSON.stringify({ ok: false, code: 'INVALID_USAGE', error: message }, null, 2));
	} else {
		console.error(`Error: ${message}`);
	}
	process.exit(ExitCode.InvalidUsage);
}

function parseFiniteNumberOption(
	flag: string,
	raw: string,
	options: { json?: boolean; integer?: boolean }
): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || (options.integer && !Number.isInteger(value))) {
		failUsage(
			`Invalid ${flag} "${raw}" (expected ${options.integer ? 'an integer' : 'a finite number'})`,
			options
		);
	}
	return value;
}

function parseBooleanOption(flag: string, raw: string, options: { json?: boolean }): boolean {
	const normalized = raw.trim().toLowerCase();
	if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
		return true;
	}
	if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
		return false;
	}
	failUsage(`Invalid ${flag} "${raw}" (expected true or false)`, options);
}

function collectProjectRootsFromDisk(): string[] {
	const roots = new Set<string>();
	for (const session of readLiveSessions()) {
		const root = session.projectRoot || session.cwd;
		if (root) roots.add(root);
	}
	return Array.from(roots);
}

function readSettingsFromDisk(
	roots: readonly string[] = collectProjectRootsFromDisk()
): CueSettings {
	for (const root of roots) {
		const loaded = loadCueConfigDetailed(root);
		if (loaded.ok && loaded.config) {
			return withoutPerRootCueSettings({
				...DEFAULT_CUE_SETTINGS,
				...loaded.config.settings,
			});
		}
	}
	return { ...DEFAULT_CUE_SETTINGS };
}

interface PlannedOfflineRootWrite {
	root: string;
	parsed: Record<string, unknown>;
	nextSettings: Record<string, unknown>;
	effectiveGlobalSettings: CueSettings;
}

function dumpCueConfigYaml(parsed: Record<string, unknown>): string {
	return yaml.dump(parsed, {
		indent: 2,
		lineWidth: 120,
		noRefs: true,
		quotingType: "'",
		forceQuotes: false,
	});
}

async function callParitySettingsWs<T>(
	action: 'cue_settings_get' | 'cue_settings_set',
	payload: Record<string, unknown>
): Promise<T> {
	const response = await withMaestroClient((client) =>
		client.sendCommand<{
			type: string;
			ok: boolean;
			data?: T;
			error?: string;
		}>({ type: action, ...payload }, `${action}_result`, WS_TIMEOUT_MS)
	);
	if (!response.ok) {
		throw new Error(response.error || `Cue settings action "${action}" failed`);
	}
	return response.data as T;
}

function parseSettingsPatch(options: CueSettingsSetOptions): Partial<CueSettings> {
	const patch: Partial<CueSettings> = {};
	if (options.timeoutMinutes !== undefined) {
		patch.timeout_minutes = parseFiniteNumberOption('--timeout-minutes', options.timeoutMinutes, {
			json: options.json,
		});
	}
	if (options.timeoutOnFail !== undefined) {
		const value = options.timeoutOnFail.trim().toLowerCase();
		if (!VALID_TIMEOUT_ON_FAIL.has(value)) {
			failUsage(
				`Invalid --timeout-on-fail "${options.timeoutOnFail}" (expected break or continue)`,
				options
			);
		}
		patch.timeout_on_fail = value as 'break' | 'continue';
	}
	if (options.maxConcurrent !== undefined) {
		patch.max_concurrent = parseFiniteNumberOption('--max-concurrent', options.maxConcurrent, {
			json: options.json,
			integer: true,
		});
	}
	if (options.queueSize !== undefined) {
		patch.queue_size = parseFiniteNumberOption('--queue-size', options.queueSize, {
			json: options.json,
			integer: true,
		});
	}
	if (options.maxGlobalConcurrent !== undefined) {
		patch.max_global_concurrent = parseFiniteNumberOption(
			'--max-global-concurrent',
			options.maxGlobalConcurrent,
			{ json: options.json, integer: true }
		);
	}
	if (options.maxChainDepth !== undefined) {
		patch.max_chain_depth = parseFiniteNumberOption('--max-chain-depth', options.maxChainDepth, {
			json: options.json,
			integer: true,
		});
	}
	if (options.maxChainRuns !== undefined) {
		patch.max_chain_runs = parseFiniteNumberOption('--max-chain-runs', options.maxChainRuns, {
			json: options.json,
			integer: true,
		});
	}
	if (options.maxRunsPerHour !== undefined) {
		patch.max_runs_per_hour = parseFiniteNumberOption(
			'--max-runs-per-hour',
			options.maxRunsPerHour,
			{ json: options.json, integer: true }
		);
	}
	if (options.circuitBreakerFailures !== undefined) {
		patch.circuit_breaker_failures = parseFiniteNumberOption(
			'--circuit-breaker-failures',
			options.circuitBreakerFailures,
			{ json: options.json, integer: true }
		);
	}
	if (options.circuitBreakerCooldownMinutes !== undefined) {
		patch.circuit_breaker_cooldown_minutes = parseFiniteNumberOption(
			'--circuit-breaker-cooldown-minutes',
			options.circuitBreakerCooldownMinutes,
			{ json: options.json }
		);
	}
	if (options.maxCostUsdPerDay !== undefined) {
		patch.max_cost_usd_per_day = parseFiniteNumberOption(
			'--max-cost-usd-per-day',
			options.maxCostUsdPerDay,
			{ json: options.json }
		);
	}
	if (options.maxTokensPerDay !== undefined) {
		patch.max_tokens_per_day = parseFiniteNumberOption(
			'--max-tokens-per-day',
			options.maxTokensPerDay,
			{ json: options.json, integer: true }
		);
	}
	if (options.susfactorEnabled !== undefined) {
		patch.susfactor_enabled = parseBooleanOption('--susfactor-enabled', options.susfactorEnabled, {
			json: options.json,
		});
	}
	if (options.susfactorThreshold !== undefined) {
		patch.susfactor_threshold = parseFiniteNumberOption(
			'--susfactor-threshold',
			options.susfactorThreshold,
			{ json: options.json }
		);
	}
	if (options.susfactorFailMode !== undefined) {
		const mode = options.susfactorFailMode.trim().toLowerCase() as CueSusFactorFailMode;
		if (!VALID_SUSFACTOR_FAIL_MODES.has(mode)) {
			failUsage(
				`Invalid --susfactor-fail-mode "${options.susfactorFailMode}" (expected open, closed, or escalate)`,
				options
			);
		}
		patch.susfactor_fail_mode = mode;
	}
	if (options.susfactorMaxChars !== undefined) {
		patch.susfactor_max_chars = parseFiniteNumberOption(
			'--susfactor-max-chars',
			options.susfactorMaxChars,
			{ json: options.json, integer: true }
		);
	}
	return patch;
}

function formatSettingsTable(settings: CueSettings): string {
	const entries = Object.entries(settings)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => [key, String(value)]);
	return formatTextTable(['SETTING', 'VALUE'], entries);
}

/** `maestro-cli cue settings get [--data-dir <path>] [--json]` */
export async function cueSettingsGet(options: CueSettingsGetOptions): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	try {
		let settings: CueSettings;
		let via: 'app' | 'offline' = 'offline';
		if (shouldUseDesktopPolicyBridge({ dataDir: options.dataDir, json: options.json })) {
			try {
				settings = await callParitySettingsWs<CueSettings>('cue_settings_get', {});
				via = 'app';
			} catch (error) {
				if (!(error instanceof MaestroNotRunningError)) throw error;
				settings = readSettingsFromDisk();
			}
		} else {
			settings = readSettingsFromDisk();
		}

		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, settings }, null, 2));
			return;
		}
		console.log(formatSettingsTable(settings));
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue settings set [--max-concurrent ...] [--json]` */
export async function cueSettingsSet(options: CueSettingsSetOptions): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	const patch = parseSettingsPatch(options);
	if (Object.keys(patch).length === 0) {
		failUsage(
			'Pass at least one setting flag (e.g. --max-concurrent, --max-global-concurrent, --max-chain-runs, --timeout-minutes, --queue-size)',
			options
		);
	}

	const useDesktop = shouldUseDesktopPolicyBridge({
		dataDir: options.dataDir,
		policyKeyFile: options.policyKeyFile,
		json: options.json,
	});

	let desktopCurrent: CueSettings | undefined;
	let via: 'app' | 'offline' = 'offline';
	if (useDesktop) {
		try {
			desktopCurrent = await callParitySettingsWs<CueSettings>('cue_settings_get', {});
			via = 'app';
		} catch (error) {
			if (!(error instanceof MaestroNotRunningError)) {
				reportPolicyErrorAndExit(error, options);
			}
		}
	}

	if (via === 'app') {
		const merged: CueSettings = withoutPerRootCueSettings({
			...(desktopCurrent ?? DEFAULT_CUE_SETTINGS),
			...patch,
		});
		const validationErrors = validateSettings(merged);
		if (validationErrors.length > 0) {
			failUsage(`Invalid Cue settings: ${validationErrors.join('; ')}`, options);
		}

		// CP1 policy gate: enforces Tier 0 floors, Tier 1/2/3 guardrails, and inline override flags.
		await enforceConfigPolicyWithInlineFlags(
			{
				chokePoint: 'config-save',
				config: {
					settings: merged as Partial<CueSettings> & Record<string, unknown>,
					subscriptions: [],
				},
			},
			{
				...options,
				actorSurface: 'cli-ws',
				forceOffline: false,
			}
		);

		try {
			const res = await callParitySettingsWs<{ settings: CueSettings; writtenRoots: string[] }>(
				'cue_settings_set',
				{ settings: merged }
			);
			if (options.json) {
				console.log(
					JSON.stringify(
						{ ok: true, via, settings: res.settings, writtenRoots: res.writtenRoots },
						null,
						2
					)
				);
				return;
			}
			console.log(
				`Updated Cue settings across ${res.writtenRoots.length} config root${res.writtenRoots.length === 1 ? '' : 's'}.`
			);
			console.log(formatSettingsTable(res.settings));
		} catch (error) {
			reportPolicyErrorAndExit(error, options);
		}
		return;
	}

	// Offline path: hold locks across all participating roots for the entire
	// read -> patch merge -> validation -> policy gate -> write sequence so
	// concurrent offline invocations never drop sibling field updates.
	const globalPatch = withoutPerRootCueSettings(patch as CueSettings);
	const roots = collectProjectRootsFromDisk();

	type OfflineOutcome =
		| { kind: 'invalid'; errors: string[] }
		| { kind: 'error'; error: unknown }
		| { kind: 'ok'; savedSettings: CueSettings; writtenRoots: string[] };

	const offlineOutcome: OfflineOutcome = await withCueYamlLocks(
		roots,
		async (): Promise<OfflineOutcome> => {
			const plannedWrites: PlannedOfflineRootWrite[] = [];
			try {
				for (const root of roots) {
					const file = readCueConfigFile(root);
					if (!file) continue;
					const parsed = (yaml.load(file.raw) ?? {}) as Record<string, unknown>;
					const existingSettings =
						parsed.settings &&
						typeof parsed.settings === 'object' &&
						!Array.isArray(parsed.settings)
							? (parsed.settings as Record<string, unknown>)
							: {};
					const nextSettings = { ...existingSettings, ...globalPatch };
					const effectiveGlobalSettings = withoutPerRootCueSettings({
						...DEFAULT_CUE_SETTINGS,
						...(nextSettings as Partial<CueSettings>),
					});
					const rootErrors = validateSettings(effectiveGlobalSettings);
					if (rootErrors.length > 0) {
						return { kind: 'invalid', errors: rootErrors };
					}
					plannedWrites.push({ root, parsed, nextSettings, effectiveGlobalSettings });
				}
			} catch (error) {
				return { kind: 'error', error };
			}

			let merged: CueSettings;
			try {
				merged =
					plannedWrites.length > 0
						? plannedWrites[0].effectiveGlobalSettings
						: withoutPerRootCueSettings({
								...readSettingsFromDisk(roots),
								...globalPatch,
							});
			} catch (error) {
				return { kind: 'error', error };
			}
			const validationErrors = validateSettings(merged);
			if (validationErrors.length > 0) {
				return { kind: 'invalid', errors: validationErrors };
			}

			// Evaluate CP1 policy on every distinct merged settings object that will be written.
			// Do not wrap in reportPolicyErrorAndExit: enforceConfigPolicyWithInlineFlags handles
			// its own exit and JSON output.
			const evaluatedKeys = new Set<string>();
			const settingsToCheck: CueSettings[] = [
				merged,
				...plannedWrites.map((w) => w.effectiveGlobalSettings),
			];
			for (const candidateSettings of settingsToCheck) {
				const key = JSON.stringify(candidateSettings);
				if (evaluatedKeys.has(key)) continue;
				evaluatedKeys.add(key);
				await enforceConfigPolicyWithInlineFlags(
					{
						chokePoint: 'config-save',
						config: {
							settings: candidateSettings as Partial<CueSettings> & Record<string, unknown>,
							subscriptions: [],
						},
					},
					{
						...options,
						actorSurface: 'cli-offline',
						forceOffline: true,
					}
				);
			}

			const writtenRoots: string[] = [];
			try {
				for (const plan of plannedWrites) {
					plan.parsed.settings = plan.nextSettings;
					writeCueConfigFile(plan.root, dumpCueConfigYaml(plan.parsed));
					writtenRoots.push(plan.root);
				}
			} catch (error) {
				return { kind: 'error', error };
			}

			return { kind: 'ok', savedSettings: merged, writtenRoots };
		}
	);

	if (offlineOutcome.kind === 'error') {
		reportPolicyErrorAndExit(offlineOutcome.error, options);
	}
	if (offlineOutcome.kind === 'invalid') {
		failUsage(`Invalid Cue settings: ${offlineOutcome.errors.join('; ')}`, options);
	}

	const { savedSettings, writtenRoots } = offlineOutcome;
	if (options.json) {
		console.log(JSON.stringify({ ok: true, via, settings: savedSettings, writtenRoots }, null, 2));
		return;
	}
	console.log(
		`Updated Cue settings across ${writtenRoots.length} config root${writtenRoots.length === 1 ? '' : 's'}.`
	);
	console.log(formatSettingsTable(savedSettings));
}
