/**
 * Crew administration CLI handlers: settings, One-Click Setup, chaos-drill,
 * and Tier-0 persona flavor pack opt-in management.
 */

import type {
	CrewSettingsPatch,
	CrewSetupCancelResult,
	CrewSetupUpdateOptions,
} from '../../../shared/crew/ipc';
import { CREW_SETUP_PRESETS } from '../../../shared/crew/constants';
import type {
	CrewBanterLevel,
	CrewChaosDrillReport,
	CrewLocalInferenceConfig,
	CrewLocalInferenceProtocol,
	CrewPersonaPackSummary,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupPreset,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
} from '../../../shared/crew/types';
import { parseCliBool, resolveCliPath } from '../../utils/parse';
import {
	BANTER_LEVELS,
	callCrew,
	emitJsonIfRequested,
	failUsage,
	parseCsv,
	parseOptionalEnum,
	printCrewTable,
	type CrewBaseOptions,
} from './common';

const SETUP_PRESETS: ReadonlySet<CrewSetupPreset> = new Set(CREW_SETUP_PRESETS);
const LOCAL_INFERENCE_PROTOCOLS: ReadonlySet<CrewLocalInferenceProtocol> = new Set([
	'ollama',
	'openai_compatible',
]);

const isClearToken = (raw: string) => raw === 'null' || raw === 'clear' || !raw.trim();
const isLocalProto = (v: string): v is CrewLocalInferenceProtocol =>
	LOCAL_INFERENCE_PROTOCOLS.has(v as CrewLocalInferenceProtocol);
const isAgMode = (v: string): v is 'skills' | 'agents' => v === 'skills' || v === 'agents';

function parseLocalInferenceJsonPatch(
	rawValue: string,
	options: { json?: boolean }
): Partial<CrewLocalInferenceConfig> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawValue);
	} catch {
		failUsage(
			'Setting "localInference" expects a JSON object (e.g. \'{"enabled":true,"protocol":"ollama"}\') or use dotted keys localInference.enabled|protocol|endpoint|model.',
			options
		);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		failUsage('Setting "localInference" expects a JSON object.', options);
	}
	const out: Partial<CrewLocalInferenceConfig> = {};
	for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
		if (k === 'enabled') {
			if (typeof v !== 'boolean') failUsage('localInference.enabled expects a boolean.', options);
			out.enabled = v;
		} else if (k === 'protocol') {
			if (typeof v !== 'string' || !isLocalProto(v)) {
				failUsage(
					`Invalid localInference.protocol "${String(v)}". Use ollama or openai_compatible.`,
					options
				);
			}
			out.protocol = v;
		} else if (k === 'endpoint') {
			if (typeof v !== 'string' || !v.trim()) {
				failUsage('localInference.endpoint expects a non-empty loopback URL string.', options);
			}
			out.endpoint = v.trim();
		} else if (k === 'model') {
			if (typeof v !== 'string') failUsage('localInference.model expects a string.', options);
			out.model = v.trim();
		} else {
			failUsage(
				`Unknown localInference field "${k}". Allowed fields: enabled, protocol, endpoint, model.`,
				options
			);
		}
	}
	if (Object.keys(out).length === 0) {
		failUsage(
			'Setting "localInference" JSON object must specify at least one field (enabled, protocol, endpoint, or model).',
			options
		);
	}
	return out;
}

function parseSettingPatch(
	key: string,
	rawValue: string,
	options: { json?: boolean }
): CrewSettingsPatch {
	const bool = (): boolean => {
		try {
			return parseCliBool(rawValue, `Setting "${key}"`);
		} catch (err) {
			return failUsage(err instanceof Error ? err.message : String(err), options);
		}
	};
	const enumVal = <T extends string>(
		guard: (v: string) => v is T,
		allowed: string,
		transform?: (s: string) => string
	): T => parseOptionalEnum(rawValue, guard, key, allowed, options, transform)!;

	switch (key) {
		case 'configDirOverride':
			return { configDirOverride: isClearToken(rawValue) ? null : resolveCliPath(rawValue) };
		case 'reposDirOverride':
			return { reposDirOverride: isClearToken(rawValue) ? null : resolveCliPath(rawValue) };
		case 'defaultBanterLevel':
			return {
				defaultBanterLevel: enumVal(
					(v): v is CrewBanterLevel => BANTER_LEVELS.has(v as CrewBanterLevel),
					'off, playful, or unhinged-lite'
				),
			};
		case 'banterMode':
			return {
				banterMode: enumVal(
					(v): v is 'deterministic' | 'ai_spiced' => v === 'deterministic' || v === 'ai_spiced',
					'deterministic or ai_spiced',
					(s) => s
				),
			};
		case 'spotlightAiPolishEnabled':
			return { spotlightAiPolishEnabled: bool() };
		case 'spotlightProvider':
			return { spotlightProvider: rawValue.trim() };
		case 'powerUserMode':
		case 'powerUser':
			return { powerUserMode: bool() };
		case 'customDraftDirectiveTemplate':
			return { customDraftDirectiveTemplate: isClearToken(rawValue) ? null : rawValue };
		case 'localInference':
			return { localInference: parseLocalInferenceJsonPatch(rawValue, options) };
		case 'localInference.enabled':
			return { localInference: { enabled: bool() } };
		case 'localInference.protocol':
			return { localInference: { protocol: enumVal(isLocalProto, 'ollama or openai_compatible') } };
		case 'localInference.endpoint': {
			const endpoint = rawValue.trim();
			if (!endpoint)
				failUsage('Setting "localInference.endpoint" expects a non-empty loopback URL.', options);
			return { localInference: { endpoint } };
		}
		case 'localInference.model':
			return {
				localInference: {
					model: rawValue === 'null' || rawValue === 'clear' ? '' : rawValue.trim(),
				},
			};
		case 'workspaceScope':
			return {
				workspaceScope: enumVal(
					(v): v is 'current' | 'all' => v === 'current' || v === 'all',
					'current or all',
					(s) => s
				),
			};
		case 'defaultWindowMode':
			return {
				defaultWindowMode: enumVal(
					(v): v is 'rolling' | 'calendar' => v === 'rolling' || v === 'calendar',
					'rolling or calendar',
					(s) => s
				),
			};
		case 'showLiveStatusBarChip':
			return { showLiveStatusBarChip: bool() };
		case 'notifyOnGateRejection':
			return { notifyOnGateRejection: bool() };
		case 'autonomyLevel':
			return failUsage(
				'Setting "autonomyLevel" is a read-only workspace policy default in crew settings; to update workspace autonomy posture, run `maestro-cli crew posture set --autonomy <autopilot|critical-only|strategic|boardroom>`.',
				options
			);
		default:
			return failUsage(`Unknown Crew setting "${key}".`, options);
	}
}

export function formatCrewSettingLines(key: string, value: unknown): string[] {
	if (value === null || value === undefined) return [`${key}: null`];
	if (Array.isArray(value)) return [`${key}: ${JSON.stringify(value)}`];
	if (typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>);
		return entries.length === 0
			? [`${key}: {}`]
			: entries.flatMap(([k, v]) => formatCrewSettingLines(`${key}.${k}`, v));
	}
	return [
		typeof value === 'string' && value.length === 0 ? `${key}: ""` : `${key}: ${String(value)}`,
	];
}

export async function crewSettingsGet(options: CrewBaseOptions): Promise<void> {
	const settings = await callCrew<CrewSettings>('settingsGet', {}, options);
	if (emitJsonIfRequested(options, settings)) return;
	for (const [k, v] of Object.entries(settings)) {
		for (const line of formatCrewSettingLines(k, v)) console.log(line);
	}
}

export async function crewSettingsSet(
	key: string,
	value: string,
	options: CrewBaseOptions
): Promise<void> {
	const patch = parseSettingPatch(key, value, options);
	const updated = await callCrew<CrewSettings>(
		'settingsSet',
		patch as Record<string, unknown>,
		options
	);
	if (emitJsonIfRequested(options, updated)) return;
	console.log(`Updated Crew setting ${key}.`);
}

function printValidationReceipt(heading: string, receipt: CrewSetupValidationReceipt): void {
	console.log(heading);
	for (const c of receipt.checks)
		console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.label}: ${c.detail}`);
	if (receipt.chaosDrill)
		console.log(`  Chaos drill: ${receipt.chaosDrill.passed ? 'BULLETPROOF' : 'FAULT'}`);
}

export async function crewSetupStatus(options: CrewBaseOptions): Promise<void> {
	const r = await callCrew<CrewSetupReadiness>('setupStatus', {}, options);
	if (emitJsonIfRequested(options, r)) return;
	console.log(`Crew Setup Readiness: ${r.ready ? 'READY' : 'INCOMPLETE'}`);
	console.log(`  git:                ${r.hasGit ? 'ok' : 'missing'}`);
	console.log(`  node >= 18:         ${r.hasNode18Plus ? 'ok' : 'missing/unsupported'}`);
	console.log(`  crew-flashmob CLI:  ${r.cliInstalled ? 'ok' : 'missing'}`);
	console.log(`  Personas installed: ${r.installedPersonaIds.length} / ${r.expectedPersonaCount}`);
	if (r.missingComponents.length > 0) {
		console.log('  Missing components:');
		for (const item of r.missingComponents)
			console.log(`    - [${item.kind}] ${item.label}: ${item.detail}`);
	}
}

type SetupBaseOpts = CrewBaseOptions & {
	harness?: string;
	allHarnesses?: boolean;
	antigravityMode?: string;
	reposDir?: string;
	dryRun?: boolean;
};

export async function crewSetupInstall(
	options: SetupBaseOpts & { preset?: string; persona?: string }
): Promise<void> {
	const preset =
		parseOptionalEnum(
			options.preset,
			(v): v is CrewSetupPreset => SETUP_PRESETS.has(v as CrewSetupPreset),
			'--preset',
			CREW_SETUP_PRESETS.join('|'),
			options
		) ?? 'all';
	const antigravityMode =
		parseOptionalEnum(
			options.antigravityMode,
			isAgMode,
			'--antigravity-mode',
			'skills or agents',
			options
		) ?? 'skills';
	const installOpts: CrewSetupInstallOptions = {
		preset,
		personas: parseCsv(options.persona),
		harnesses: parseCsv(options.harness),
		allHarnesses: options.allHarnesses === true,
		antigravityMode,
		reposDir: options.reposDir ? resolveCliPath(options.reposDir) : undefined,
		dryRun: options.dryRun === true,
	};

	if (options.dryRun) {
		const plan = await callCrew<CrewSetupInstallPlan>(
			'setupPreview',
			installOpts as unknown as Record<string, unknown>,
			options
		);
		if (emitJsonIfRequested(options, plan)) return;
		console.log(
			`Crew Setup Dry-Run Plan (preset=${plan.options.preset}, antigravity=${plan.options.antigravityMode})`
		);
		console.log(`  Target repo: ${plan.repoTargetLabel}`);
		console.log(`  Personas:    ${plan.personasToInstall.join(', ') || '(none)'}`);
		console.log(`  Harnesses:   ${plan.harnessesToConfigure.join(', ') || '(none)'}`);
		return;
	}

	const receipt = await callCrew<CrewSetupValidationReceipt>(
		'setupInstall',
		installOpts as unknown as Record<string, unknown>,
		options
	);
	if (emitJsonIfRequested(options, receipt)) return;
	printValidationReceipt(
		`Crew Setup Install: ${receipt.passed ? 'VERIFIED READY' : 'NEEDS ATTENTION'}`,
		receipt
	);
}

export async function crewSetupUpdate(options: SetupBaseOpts): Promise<void> {
	const antigravityMode = parseOptionalEnum(
		options.antigravityMode,
		isAgMode,
		'--antigravity-mode',
		'skills or agents',
		options
	);
	const updateOpts: CrewSetupUpdateOptions = {
		harnesses: parseCsv(options.harness),
		allHarnesses: options.allHarnesses === true,
		...(antigravityMode ? { antigravityMode } : {}),
		reposDir: options.reposDir ? resolveCliPath(options.reposDir) : undefined,
		dryRun: options.dryRun === true,
	};
	const receipt = await callCrew<CrewSetupValidationReceipt>(
		'setupUpdate',
		updateOpts as unknown as Record<string, unknown>,
		options
	);
	if (emitJsonIfRequested(options, receipt)) return;
	console.log(`Crew Setup Update: ${receipt.passed ? 'VERIFIED READY' : 'NEEDS ATTENTION'}`);
}

export async function crewSetupValidate(options: CrewBaseOptions): Promise<void> {
	const receipt = await callCrew<CrewSetupValidationReceipt>('setupValidate', {}, options);
	if (emitJsonIfRequested(options, receipt)) return;
	printValidationReceipt(
		`Crew Setup Validation: ${receipt.passed ? 'VERIFIED READY' : 'FAILED'}`,
		receipt
	);
}

export async function crewSetupCancel(options: CrewBaseOptions): Promise<void> {
	const result = await callCrew<CrewSetupCancelResult>('setupCancel', {}, options);
	if (emitJsonIfRequested(options, result)) return;
	console.log(
		result.cancelled
			? 'Cancelled in-flight Crew setup operation.'
			: 'No active Crew setup operation to cancel.'
	);
}

export async function crewChaosDrill(options: CrewBaseOptions): Promise<void> {
	const report = await callCrew<CrewChaosDrillReport>('chaosDrill', {}, options);
	if (emitJsonIfRequested(options, report)) return;
	console.log(`Chaos Drill: ${report.passed ? 'BULLETPROOF' : 'FAULT'} (${report.durationMs}ms)`);
	for (const c of report.checks)
		console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail}`);
}

export async function crewPacksList(options: CrewBaseOptions): Promise<void> {
	const packs = await callCrew<CrewPersonaPackSummary[]>('packsList', {}, options);
	if (emitJsonIfRequested(options, packs)) return;
	if (packs.length === 0) return console.log('No Tier-0 Crew persona flavor packs installed.');
	printCrewTable(
		['Pack ID', 'Label', 'Provenance', 'Opt-In', 'Status', 'Personas'],
		packs.map((p) => [
			p.packId,
			p.label,
			p.provenanceBadge,
			p.optedIn ? 'opted-in' : 'disabled',
			p.active ? 'active' : 'inactive',
			String(p.personaCount),
		])
	);
}

async function togglePersonaPack(
	action: 'packOptIn' | 'packOptOut',
	packId: string,
	options: CrewBaseOptions
): Promise<void> {
	const trimmed = packId.trim();
	if (!trimmed) failUsage('A pack-id argument is required.', options);
	const summary = await callCrew<CrewPersonaPackSummary>(action, { packId: trimmed }, options);
	if (emitJsonIfRequested(options, summary)) return;
	console.log(
		`${action === 'packOptIn' ? 'Opted in' : 'Opted out'} Crew persona pack "${summary.packId}" (${summary.provenanceBadge}, active=${summary.active}).`
	);
}

export const crewPackOptIn = (packId: string, options: CrewBaseOptions) =>
	togglePersonaPack('packOptIn', packId, options);
export const crewPackOptOut = (packId: string, options: CrewBaseOptions) =>
	togglePersonaPack('packOptOut', packId, options);
