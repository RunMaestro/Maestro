/**
 * Crew operational control loop CLI handlers: squad drafting, pushback resolution,
 * posture overrides, live meter projections, and watchdog acknowledgements.
 */

import type { CrewWatchdogAckResult, CrewWsCommandAction } from '../../../shared/crew/ipc';
import {
	isCrewPostureAutonomyLevel,
	isCrewRigorLevel,
	isCrewSquadDraftPreset,
	normalizeCrewPostureAutonomy,
} from '../../../shared/crew/constants';
import type {
	CrewMeterSnapshot,
	CrewPostureConfig,
	CrewPushbackAction,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewSquadDraft,
	CrewSquadVerificationMode,
} from '../../../shared/crew/types';
import { ExitCode } from '../../exit-codes';
import {
	callScopedCrew,
	emitJsonIfRequested,
	failCrew,
	failUsage,
	parseCrewIntOption,
	parseCsv,
	parseOptionalEnum,
	printCrewTable,
	scopeParams,
	type CrewCommonOptions,
} from './common';

const AUTONOMY_CHOICES = 'autopilot, critical-only, strategic, or boardroom';
const normAutonomy = (s: string) => s.trim().toLowerCase().replace(/_/g, '-');

export async function crewDraft(
	options: CrewCommonOptions & {
		preset?: string;
		personas?: string;
		verify?: string;
		waves?: string;
		autonomy?: string;
		mode?: string;
	}
): Promise<void> {
	const presetId = parseOptionalEnum(
		options.preset,
		isCrewSquadDraftPreset,
		'--preset',
		'auto, founding-5, core-build, fast-spike, security-red-team, ops, growth, all, or custom',
		options
	);
	const personas = parseCsv(options.personas)?.map((s) => s.toLowerCase());
	const autonomy = parseOptionalEnum(
		options.autonomy,
		isCrewPostureAutonomyLevel,
		'--autonomy',
		AUTONOMY_CHOICES,
		options,
		normAutonomy
	);
	const waves = parseCrewIntOption(options.waves, '--waves', options, { min: 1 });
	const targetMode =
		parseOptionalEnum(
			options.mode,
			(v): v is 'composer' | 'autorun' => v === 'composer' || v === 'autorun',
			'--mode',
			'composer or autorun',
			options
		) ?? 'composer';

	const draft = await callScopedCrew<CrewSquadDraft>('draftSquad', options, (ws) => ({
		...(presetId ? { presetId } : {}),
		...(personas ? { personas } : {}),
		...(options.verify ? { verificationMode: options.verify as CrewSquadVerificationMode } : {}),
		...(waves !== undefined ? { expectedWaves: waves } : {}),
		...(autonomy ? { autonomy } : {}),
		targetMode,
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
	}));
	if (emitJsonIfRequested(options, draft)) return;

	const rosterSummary =
		draft.presetId === 'auto' && draft.personas.length === 0
			? 'auto (Crew analyzes prompt & picks minimal team)'
			: draft.personas.join(', ');
	console.log(
		`Squad Draft (${draft.presetId}): ${rosterSummary} | ${draft.weightEstimate.label}: ~${draft.weightEstimate.relativeWeight.toFixed(1)}x (${draft.weightEstimate.weightTier}, ${draft.weightEstimate.confidence})`
	);
	if (draft.weightEstimate.historicalCostBandNote) {
		console.log(draft.weightEstimate.historicalCostBandNote);
	}
	console.log('\nPreamble:');
	console.log(draft.preamble);
}

export async function crewPushbackList(
	options: CrewCommonOptions & { includeResolved?: boolean }
): Promise<void> {
	const items = await callScopedCrew<CrewPushbackItem[]>('pushbackList', options, (ws) => ({
		...scopeParams(ws),
		includeResolved: options.includeResolved === true,
	}));
	if (emitJsonIfRequested(options, items)) return;
	if (items.length === 0) return console.log('No Crew pushbacks found.');
	printCrewTable(
		['ID', 'Persona', 'Severity', 'Status', 'Summary'],
		items.map((item) => [
			item.pushbackId,
			item.personaId,
			item.safeGateHardBlock ? `${item.severity} (SafeGate)` : item.severity,
			item.status,
			item.askSummary.slice(0, 80),
		])
	);
}

export async function crewPushbackResolve(
	action: CrewPushbackAction,
	id: string,
	options: CrewCommonOptions & { persona?: string; reason?: string }
): Promise<void> {
	const reason = options.reason?.trim();
	if ((action === 'override' || action === 'guidance') && !reason) {
		failUsage(
			`${action === 'override' ? 'Override' : 'Guidance'} requires a non-empty --reason explanation.`,
			options
		);
	}
	const receipt = await callScopedCrew<CrewPushbackReceipt>('pushbackResolve', options, (ws) => ({
		pushbackId: id.trim(),
		action,
		expectedStatus: 'open',
		...(reason ? { reason } : {}),
		...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
	}));

	if (!receipt.ok) {
		failCrew(
			receipt.error || `Pushback ${action} failed (${receipt.errorCode ?? 'ERROR'})`,
			options,
			ExitCode.GeneralError,
			receipt.errorCode || undefined
		);
	}
	if (emitJsonIfRequested(options, receipt)) return;
	console.log(
		`Pushback ${receipt.pushbackId} ${receipt.status} (persisted to ${receipt.persistedTo}${receipt.crewCliSynced ? ', synced via crew CLI' : ', local journal'}).`
	);
}

export async function crewPostureGet(
	options: CrewCommonOptions & { persona?: string }
): Promise<void> {
	const posture = await callScopedCrew<CrewPostureConfig>('postureGet', options, (ws) => ({
		...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
		...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
	}));
	if (emitJsonIfRequested(options, posture)) return;

	console.log(
		`Crew Posture (${posture.workspaceId}): rigor=${posture.rigor} | autonomy=${posture.autonomy} | source=${posture.source} (${posture.persistenceTarget})`
	);
	const overrides = Object.entries(posture.personaRigorOverrides);
	if (overrides.length > 0) {
		console.log(
			`Per-persona rigor overrides: ${overrides.map(([p, r]) => `${p}=${r}`).join(', ')}`
		);
	}
}

export async function crewPostureSet(
	options: CrewCommonOptions & {
		rigor?: string;
		autonomy?: string;
		persona?: string;
		clear?: boolean;
	}
): Promise<void> {
	const rigor = parseOptionalEnum(
		options.rigor,
		isCrewRigorLevel,
		'--rigor',
		'off, lite, full, or paranoid',
		options
	);
	const rawAutonomy = parseOptionalEnum(
		options.autonomy,
		isCrewPostureAutonomyLevel,
		'--autonomy',
		AUTONOMY_CHOICES,
		options,
		normAutonomy
	);
	const autonomy = rawAutonomy ? normalizeCrewPostureAutonomy(rawAutonomy) : undefined;

	if (!options.clear && rigor === undefined && autonomy === undefined) {
		failUsage('Specify --rigor <level>, --autonomy <level>, or --clear.', options);
	}

	const action: CrewWsCommandAction =
		rigor !== undefined && autonomy === undefined
			? 'rigorSet'
			: autonomy !== undefined && rigor === undefined
				? 'autonomySet'
				: 'postureSet';

	const updated = await callScopedCrew<CrewPostureConfig>(action, options, (ws) => ({
		...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
		...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
		...(rigor !== undefined ? { rigor } : {}),
		...(autonomy !== undefined ? { autonomy } : {}),
		...(options.clear ? { clearOverride: true } : {}),
	}));
	if (emitJsonIfRequested(options, updated)) return;
	console.log(
		`Updated Crew Posture (${updated.workspaceId}): rigor=${updated.rigor} | autonomy=${updated.autonomy} (${updated.persistenceTarget}).`
	);
}

export async function crewMeter(
	options: CrewCommonOptions & {
		watch?: boolean;
		interval?: string;
		persona?: string;
		includeAcknowledged?: boolean;
		maxIterations?: number;
	}
): Promise<void> {
	const intervalMs =
		parseCrewIntOption(options.interval, '--interval', options, { min: 250 }) ?? 2000;

	const renderOnce = async (): Promise<void> => {
		const snapshot = await callScopedCrew<CrewMeterSnapshot>('meterGet', options, (ws) => ({
			workspaceId: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
			includeAcknowledged: options.includeAcknowledged === true,
		}));
		if (emitJsonIfRequested(options, snapshot)) return;

		if (snapshot.meters.length === 0 && snapshot.alerts.length === 0) {
			return console.log('No active [crew-meter] streams or Watchdog alerts.');
		}
		if (snapshot.meters.length > 0) {
			printCrewTable(
				['Persona', 'Run / Slice', 'Turns', 'Billable Tok', 'Burn Rate', 'Projected +3T'],
				snapshot.meters.map((m) => [
					m.personaId,
					m.runOrSliceKey,
					String(m.kTurns),
					m.observedBillableTokens.toLocaleString(),
					m.billableTokensPerMin !== null ? `${m.billableTokensPerMin}/m` : 'warming',
					m.estimatedCostUsd !== null ? `$${m.estimatedCostUsd.toFixed(2)}` : 'Unpriced model',
				])
			);
		}
		if (snapshot.alerts.length > 0) {
			console.log('\nActive Watchdog Alerts:');
			for (const alert of snapshot.alerts) {
				const reason = alert.invLlm07Reason ?? alert.triggeredRules.join(', ');
				console.log(
					`- [${alert.severity.toUpperCase()}] ${alert.personaId} (${alert.runOrSliceKey}): ${reason}`
				);
			}
		}
	};

	await renderOnce();
	if (options.watch) {
		const maxLoops = options.maxIterations ?? Number.POSITIVE_INFINITY;
		for (let count = 1; count < maxLoops; count += 1) {
			await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
			await renderOnce();
		}
	}
}

export async function crewWatchdogAck(
	alertId: string,
	options: CrewCommonOptions & { persona?: string; run?: string }
): Promise<void> {
	const trimmed = alertId.trim();
	if (!trimmed) failUsage('An alert-id argument is required.', options);
	const result = await callScopedCrew<CrewWatchdogAckResult>('watchdogAck', options, (ws) => ({
		alertId: trimmed,
		...(options.run ? { runOrSliceKey: options.run.trim() } : {}),
		...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
		...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
	}));
	if (emitJsonIfRequested(options, result)) return;
	console.log(
		result.acknowledged
			? `Acknowledged Watchdog alert ${result.alertId}.`
			: `Watchdog alert ${result.alertId} was not found or already acknowledged.`
	);
}
