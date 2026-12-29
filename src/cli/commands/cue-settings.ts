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
 *
 * `--save-battery` and `--injection-second-opinion` are the exceptions
 * ({@link APP_SWITCHES}): they belong to this computer, not to a project, so
 * they are app settings and never touch a cue.yaml.
 */

import * as yaml from 'js-yaml';
import {
	DEFAULT_CUE_SETTINGS,
	withoutPerRootCueSettings,
	type CueSettings,
} from '../../shared/cue/contracts';
import { DEFAULT_CUE_SAVE_BATTERY } from '../../shared/cue/battery-hold';
import { DEFAULT_CUE_INJECTION_SECOND_OPINION } from '../../shared/cue/injection-second-opinion';
import type { CueSusFactorFailMode } from '../../shared/cue/policy-contracts';
import { readCueConfigFile, writeCueConfigFile } from '../../main/cue/config/cue-config-repository';
import { validateSettings } from '../../main/cue/config/cue-config-validator';
import { withCueYamlLocks } from '../../main/cue/config/cue-yaml-lock';
import { loadCueConfigDetailed } from '../../main/cue/cue-yaml-loader';
import { formatTextTable } from '../output/formatter';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { readLiveSessions, readSettingValue, writeSettingValue } from '../services/storage';
import {
	callCueBridge,
	callCueBridgeOrOffline,
	enforceConfigPolicyWithInlineFlags,
	failUsage,
	reportPolicyErrorAndExit,
	runCueAction,
	type InlineCuePolicyOptions,
} from '../services/cue-policy-cli';
import { parseCliBool } from '../utils/parse';
import { isRecord } from '../../shared/typeGuards';
import { pluralize } from '../../shared/stringUtils';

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
	/** This computer's Save battery switch (app setting, not cue.yaml). */
	saveBattery?: string;
	/** This computer's second opinion on a prompt-injection hit (app setting). */
	injectionSecondOpinion?: string;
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
	try {
		return parseCliBool(raw, flag);
	} catch {
		failUsage(`Invalid ${flag} "${raw}" (expected true or false)`, options);
	}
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

type SettingDescriptor =
	| {
			opt: keyof CueSettingsSetOptions;
			flag: string;
			key: keyof CueSettings;
			kind: 'number' | 'integer' | 'boolean';
	  }
	| {
			opt: keyof CueSettingsSetOptions;
			flag: string;
			key: keyof CueSettings;
			kind: 'enum';
			allowed: ReadonlySet<string>;
			expected: string;
	  };

const SETTINGS_DESCRIPTORS: readonly SettingDescriptor[] = [
	{ opt: 'timeoutMinutes', flag: '--timeout-minutes', key: 'timeout_minutes', kind: 'number' },
	{
		opt: 'timeoutOnFail',
		flag: '--timeout-on-fail',
		key: 'timeout_on_fail',
		kind: 'enum',
		allowed: VALID_TIMEOUT_ON_FAIL,
		expected: 'break or continue',
	},
	{ opt: 'maxConcurrent', flag: '--max-concurrent', key: 'max_concurrent', kind: 'integer' },
	{ opt: 'queueSize', flag: '--queue-size', key: 'queue_size', kind: 'integer' },
	{
		opt: 'maxGlobalConcurrent',
		flag: '--max-global-concurrent',
		key: 'max_global_concurrent',
		kind: 'integer',
	},
	{ opt: 'maxChainDepth', flag: '--max-chain-depth', key: 'max_chain_depth', kind: 'integer' },
	{ opt: 'maxChainRuns', flag: '--max-chain-runs', key: 'max_chain_runs', kind: 'integer' },
	{ opt: 'maxRunsPerHour', flag: '--max-runs-per-hour', key: 'max_runs_per_hour', kind: 'integer' },
	{
		opt: 'circuitBreakerFailures',
		flag: '--circuit-breaker-failures',
		key: 'circuit_breaker_failures',
		kind: 'integer',
	},
	{
		opt: 'circuitBreakerCooldownMinutes',
		flag: '--circuit-breaker-cooldown-minutes',
		key: 'circuit_breaker_cooldown_minutes',
		kind: 'integer',
	},
	{
		opt: 'maxCostUsdPerDay',
		flag: '--max-cost-usd-per-day',
		key: 'max_cost_usd_per_day',
		kind: 'number',
	},
	{
		opt: 'maxTokensPerDay',
		flag: '--max-tokens-per-day',
		key: 'max_tokens_per_day',
		kind: 'integer',
	},
	{
		opt: 'susfactorEnabled',
		flag: '--susfactor-enabled',
		key: 'susfactor_enabled',
		kind: 'boolean',
	},
	{
		opt: 'susfactorThreshold',
		flag: '--susfactor-threshold',
		key: 'susfactor_threshold',
		kind: 'number',
	},
	{
		opt: 'susfactorFailMode',
		flag: '--susfactor-fail-mode',
		key: 'susfactor_fail_mode',
		kind: 'enum',
		allowed: VALID_SUSFACTOR_FAIL_MODES,
		expected: 'open, closed, or escalate',
	},
	{
		opt: 'susfactorMaxChars',
		flag: '--susfactor-max-chars',
		key: 'susfactor_max_chars',
		kind: 'integer',
	},
];

function parseSettingsPatch(options: CueSettingsSetOptions): Partial<CueSettings> {
	const patch: Record<string, unknown> = {};
	for (const desc of SETTINGS_DESCRIPTORS) {
		const raw = options[desc.opt];
		if (typeof raw !== 'string') continue;
		if (desc.kind === 'number' || desc.kind === 'integer') {
			patch[desc.key] = parseFiniteNumberOption(desc.flag, raw, {
				json: options.json,
				integer: desc.kind === 'integer',
			});
		} else if (desc.kind === 'boolean') {
			patch[desc.key] = parseBooleanOption(desc.flag, raw, { json: options.json });
		} else if (desc.kind === 'enum') {
			const value = raw.trim().toLowerCase();
			if (!desc.allowed.has(value)) {
				failUsage(`Invalid ${desc.flag} "${raw}" (expected ${desc.expected})`, options);
			}
			patch[desc.key] = value;
		}
	}
	return patch as Partial<CueSettings>;
}

interface AppSwitch {
	/** The option on the command line, and the key in the JSON output. */
	opt: 'saveBattery' | 'injectionSecondOpinion';
	flag: string;
	/** The app setting it writes. */
	setting: string;
	fallback: boolean;
	/** Its row in the text table. */
	row: string;
	on: string;
	off: string;
}

/** The switches of this computer: app settings, saved apart from any cue.yaml. */
const APP_SWITCHES: readonly AppSwitch[] = [
	{
		opt: 'saveBattery',
		flag: '--save-battery',
		setting: 'cueSaveBattery',
		fallback: DEFAULT_CUE_SAVE_BATTERY,
		row: 'save_battery (this computer)',
		on: 'Save battery is on: heartbeat, scheduled and GitHub agent work waits for power on battery',
		off: 'Save battery is off: Cue runs the same on battery',
	},
	{
		opt: 'injectionSecondOpinion',
		flag: '--injection-second-opinion',
		setting: 'cueInjectionSecondOpinion',
		fallback: DEFAULT_CUE_INJECTION_SECOND_OPINION,
		row: 'injection_second_opinion (this computer)',
		on: 'The second opinion is on: text the local prompt-injection screen flags goes to your System One engine before a run is stopped. A cloud engine is sent only text of a public GitHub repository',
		off: 'The second opinion is off: a hit on the local prompt-injection screen stops the run, except on the comments of a verified review bot',
	},
];

type AppSwitchValues = Partial<Record<AppSwitch['opt'], boolean>>;

function readAppSwitches(): AppSwitchValues {
	return Object.fromEntries(
		APP_SWITCHES.map(({ opt, setting, fallback }) => {
			const stored = readSettingValue(setting);
			return [opt, typeof stored === 'boolean' ? stored : fallback];
		})
	);
}

function formatSettingsTable(settings: CueSettings, switches: AppSwitchValues = {}): string {
	const entries = Object.entries(settings)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => [key, String(value)]);
	for (const { opt, row } of APP_SWITCHES) {
		if (switches[opt] !== undefined) entries.push([row, String(switches[opt])]);
	}
	return formatTextTable(['SETTING', 'VALUE'], entries);
}

/** `maestro-cli cue settings get [--data-dir <path>] [--json]` */
export async function cueSettingsGet(options: CueSettingsGetOptions): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	await runCueAction(
		options,
		() =>
			callCueBridgeOrOffline<CueSettings>('cue_settings_get', {}, () => readSettingsFromDisk(), {
				dataDir: options.dataDir,
				json: options.json,
				fallbackError: 'Cue settings action "cue_settings_get" failed',
			}),
		{
			json: (settings, via) => ({ ok: true, via, settings, ...readAppSwitches() }),
			text: (settings) => console.log(formatSettingsTable(settings, readAppSwitches())),
		}
	);
}

/** `maestro-cli cue settings set [--max-concurrent ...] [--json]` */
export async function cueSettingsSet(options: CueSettingsSetOptions): Promise<void> {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	const patch = parseSettingsPatch(options);
	const switches = APP_SWITCHES.flatMap((appSwitch) => {
		const raw = options[appSwitch.opt];
		if (raw === undefined) return [];
		return [{ ...appSwitch, value: parseBooleanOption(appSwitch.flag, raw, options) }];
	});
	const changesYaml = Object.keys(patch).length > 0;
	if (switches.length > 0) {
		// Refused rather than half applied: the cue.yaml write below can still be
		// blocked by policy, and by then the switch would have moved.
		if (changesYaml) {
			failUsage(
				`${switches[0].flag} is this computer's setting and is saved apart from the cue.yaml settings. Set it in its own command`,
				options
			);
		}
		for (const { setting, value } of switches) writeSettingValue(setting, value);
		console.log(
			options.json
				? JSON.stringify({
						ok: true,
						...Object.fromEntries(switches.map(({ opt, value }) => [opt, value])),
					})
				: switches.map(({ value, on, off }) => `${value ? on : off}.`).join('\n')
		);
		return;
	}
	if (!changesYaml) {
		failUsage(
			'Pass at least one setting flag (e.g. --max-concurrent, --max-global-concurrent, --max-chain-runs, --timeout-minutes, --queue-size, --save-battery, --injection-second-opinion)',
			options
		);
	}

	let desktopCurrent: CueSettings | undefined;
	let via: 'app' | 'offline' = 'offline';
	try {
		const probe = await callCueBridgeOrOffline<CueSettings | undefined>(
			'cue_settings_get',
			{},
			() => undefined,
			{
				dataDir: options.dataDir,
				policyKeyFile: options.policyKeyFile,
				json: options.json,
				fallbackError: 'Cue settings action "cue_settings_get" failed',
			}
		);
		desktopCurrent = probe.data;
		via = probe.via;
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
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

		await runCueAction(
			options,
			async () => ({
				data: await callCueBridge<{ settings: CueSettings; writtenRoots: string[] }>(
					'cue_settings_set',
					{ settings: merged },
					{ fallbackError: 'Cue settings action "cue_settings_set" failed' }
				),
				via: 'app' as const,
			}),
			{
				json: (res, viaTag) => ({
					ok: true,
					via: viaTag,
					settings: res.settings,
					writtenRoots: res.writtenRoots,
				}),
				text: (res) => {
					console.log(
						`Updated Cue settings across ${pluralize(res.writtenRoots.length, 'config root')}.`
					);
					console.log(formatSettingsTable(res.settings));
				},
			}
		);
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
					const existingSettings = isRecord(parsed.settings) ? parsed.settings : {};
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
	console.log(`Updated Cue settings across ${pluralize(writtenRoots.length, 'config root')}.`);
	console.log(formatSettingsTable(savedSettings));
}
