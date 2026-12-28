/**
 * Crew stage, telemetry, diagram, federation, and analytics CLI handlers.
 */

import { describeCrewTurnCapAlert } from '../../../shared/crew/constants';
import type { CrewDiagramExportResult } from '../../../shared/crew/ipc';
import type {
	CrewChemistryReport,
	CrewDiffAttributionMap,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewQuadrantReport,
	CrewStatusSummary,
	CrewTaskSession,
	CrewTrophyCase,
} from '../../../shared/crew/types';
import { ExitCode } from '../../exit-codes';
import {
	callCrew,
	callScopedCrew,
	emitJsonIfRequested,
	failCrew,
	failUsage,
	parseAnalyticsHorizon,
	parseCrewIntOption,
	parseCsv,
	parseOptionalEnum,
	parseWindowMode,
	printCrewTable,
	scopeParams,
	writeExportFile,
	type CrewBaseOptions,
	type CrewCommonOptions,
} from './common';

export async function crewStatus(options: CrewCommonOptions & { remote?: string }): Promise<void> {
	if (options.remote) {
		const peerId = options.remote.trim();
		if (!peerId) failUsage('A non-empty peer ID is required for --remote.', options);
		const snapshot = await callCrew<CrewFederationPeerSnapshot | null>(
			'federationSnapshot',
			{ peerId },
			options
		);
		if (!snapshot) {
			failCrew(
				`No hosted remote Crew mirror found for peer "${peerId}".`,
				options,
				ExitCode.GeneralError
			);
		}
		if (emitJsonIfRequested(options, snapshot)) return;
		console.log(`Maestro Crew (HOSTED · ${snapshot.hostLabel}, Read-Only Mirror):`);
		console.log(`  Peer ID:            ${snapshot.peerId}`);
		console.log(
			`  Connection:         ${snapshot.connectionState}${snapshot.stale ? ' (stale)' : ''}${snapshot.offline ? ' (offline)' : ''}`
		);
		console.log(
			`  Latency:            ${snapshot.latencyMs !== null ? `${snapshot.latencyMs}ms` : '--'}`
		);
		console.log(`  Mirrored tasks:     ${snapshot.tasks.length}`);
		console.log(`  Mirrored roster:    ${snapshot.roster.length}`);
		console.log(`  Active alerts:      ${snapshot.alerts.length}`);
		return;
	}

	const status = await callScopedCrew<CrewStatusSummary>('status', options, (ws) =>
		scopeParams(ws)
	);
	if (emitJsonIfRequested(options, status)) return;
	console.log(`Maestro Crew: ${status.enabled ? 'ENABLED' : 'DISABLED'}`);
	console.log(
		`  Setup ready:        ${status.setupReady ? 'yes' : 'no (run `maestro-cli crew setup status`)'}`
	);
	console.log(`  Ledger connected:   ${status.ledgerConnected ? 'yes' : 'no'}`);
	console.log(`  Watched workspaces: ${status.watchedWorkspaceCount}`);
	console.log(`  Active tasks:       ${status.activeTaskCount}`);
	console.log(`  Hired / Engaged:    ${status.hiredPersonaCount} / ${status.engagedPersonaCount}`);
	console.log(
		`  Audited VV:         ${status.reconciliation.totalAuditedVv.toFixed(2)} (Reconciled tokens: ${status.reconciliation.totalReconciledTokens.toLocaleString()})`
	);
}

export async function crewTasks(
	options: CrewCommonOptions & { activeOnly?: boolean; limit?: string }
): Promise<void> {
	const limit = parseCrewIntOption(options.limit, '--limit', options, { min: 1 });
	const tasks = await callScopedCrew<CrewTaskSession[]>('tasks', options, (ws) => ({
		...scopeParams(ws),
		activeOnly: options.activeOnly === true,
		...(limit !== undefined ? { limit } : {}),
	}));
	if (emitJsonIfRequested(options, tasks)) return;
	if (tasks.length === 0) return console.log('No Crew tasks found.');
	printCrewTable(
		['Task ID', 'Title', 'Status', 'Progress', 'Gate Ledger', 'Personas'],
		tasks.map((t) => [
			t.taskId,
			t.title,
			t.status,
			`${t.progressPct}%`,
			t.gateLedgerBadge,
			t.engagedPersonaIds.join(', ') || '-',
		])
	);
	const capped = tasks.filter((t) => (t.turnCapAlerts?.length ?? 0) > 0);
	if (capped.length > 0) {
		console.log('');
		console.log('Turn cap reached:');
		for (const t of capped) {
			for (const alert of t.turnCapAlerts ?? []) {
				console.log(`  ${t.taskId}: ${describeCrewTurnCapAlert(alert)}`);
			}
		}
	}
}

export async function crewDiagram(
	taskId: string,
	options: CrewCommonOptions & {
		view?: string;
		atStep?: string;
		format?: string;
		output?: string;
	}
): Promise<void> {
	const view =
		parseOptionalEnum(
			options.view,
			(v): v is 'sequence' | 'activity' => v === 'sequence' || v === 'activity',
			'--view',
			'sequence or activity',
			options
		) ?? 'activity';
	const format =
		parseOptionalEnum(
			options.format,
			(v): v is 'json' | 'mermaid' | 'svg' => v === 'json' || v === 'mermaid' || v === 'svg',
			'--format',
			'json, mermaid, or svg',
			options
		) ?? 'mermaid';
	const atStep = parseCrewIntOption(options.atStep, '--at-step', options, { min: 0 });

	const result = await callScopedCrew<CrewDiagramExportResult>('diagramExport', options, () => ({
		taskId: taskId.trim(),
		view,
		format,
		...(atStep !== undefined ? { atStep } : {}),
		sanitized: options.sanitized === true,
	}));

	if (options.output) {
		const outputPath = writeExportFile(options.output, result.content);
		if (
			emitJsonIfRequested(options, {
				success: true,
				outputPath,
				taskId: result.taskId,
				view: result.view,
				format: result.format,
				sanitized: result.sanitized,
				bytes: Buffer.byteLength(result.content, 'utf8'),
			})
		) {
			return;
		}
		console.log(`Exported ${result.view} diagram (${result.format}) to ${outputPath}`);
		return;
	}
	if (emitJsonIfRequested(options, result)) return;
	console.log(result.content);
}

export async function crewRefresh(options: CrewCommonOptions): Promise<void> {
	const status = await callScopedCrew<CrewStatusSummary>('refresh', options, () => ({}));
	if (emitJsonIfRequested(options, status)) return;
	console.log(
		`Refreshed Crew telemetry (tasks: ${status.activeTaskCount}, hired: ${status.hiredPersonaCount}, audited VV: ${status.reconciliation.totalAuditedVv.toFixed(2)}).`
	);
}

export async function crewFederationPeers(options: CrewBaseOptions): Promise<void> {
	const peers = await callCrew<CrewFederationPeerSummary[]>('federationPeers', {}, options);
	if (emitJsonIfRequested(options, peers)) return;
	if (peers.length === 0) return console.log('No federated Crew peers configured.');
	printCrewTable(
		['Peer ID', 'Host', 'State', 'Latency', 'Tasks', 'Alerts'],
		peers.map((p) => [
			p.peerId,
			p.hostLabel,
			`${p.connectionState}${p.stale ? ' (stale)' : ''}${p.offline ? ' (offline)' : ''}`,
			p.latencyMs !== null ? `${p.latencyMs}ms` : '--',
			String(p.activeTaskCount),
			String(p.alertCount),
		])
	);
}

export async function crewDiffAttribution(
	options: CrewCommonOptions & { ref?: string; files?: string }
): Promise<void> {
	const files = parseCsv(options.files);
	const map = await callScopedCrew<CrewDiffAttributionMap>('diffAttribution', options, (ws) => ({
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		...(ws.explicitWorkspaceRoot ? { cwd: ws.explicitWorkspaceRoot } : {}),
		...(options.ref ? { ref: options.ref.trim() } : {}),
		...(files ? { files } : {}),
		sanitized: options.sanitized === true,
	}));
	if (emitJsonIfRequested(options, map)) return;

	const entries = Object.values(map.files);
	if (entries.length === 0) return console.log('No diff files found for Crew attribution.');
	printCrewTable(
		['File', 'Provenance', 'Author', 'Verifier', 'Receipt'],
		entries.map((f) => [
			f.relPath,
			f.provenance,
			f.authorPersonaId ?? '-',
			f.verifierPersonaId ?? '-',
			f.receiptRef ?? '-',
		])
	);
	if (map.truncatedCount > 0) {
		console.log(`Note: ${map.truncatedCount} additional files omitted (cap: ${map.fileCap}).`);
	}
}

type AnalyticsOptions = CrewCommonOptions & { horizon?: string; mode?: string; enclave?: string };

async function fetchAnalytics<T>(
	action: 'analyticsQuadrant' | 'analyticsChemistry',
	options: AnalyticsOptions
): Promise<T> {
	const horizon = parseAnalyticsHorizon(options.horizon, options);
	const windowMode = parseWindowMode(options.mode, options);
	return callScopedCrew<T>(action, options, (ws) => ({
		...scopeParams(ws, { ...options, includeAllFlag: true }),
		horizon,
		windowMode,
		sanitized: options.sanitized === true,
	}));
}

export async function crewAnalyticsQuadrant(options: AnalyticsOptions): Promise<void> {
	const report = await fetchAnalytics<CrewQuadrantReport>('analyticsQuadrant', options);
	if (emitJsonIfRequested(options, report)) return;

	console.log(
		`Crew Cost-to-VV Quadrant (${report.scope.horizon}, ${report.xAxisMode}, threshold=${report.thresholdMode})`
	);
	if (report.scope.enclaveIsolationNotice) {
		console.log(`Scope: ${report.scope.enclaveIsolationNotice}`);
	}
	if (report.points.length === 0) {
		console.log(
			`No personas meet the n >= 5 verified run threshold yet (${report.lowSampleBench.length} on Low-Sample Bench).`
		);
		return;
	}
	printCrewTable(
		['Persona', 'Archetype', 'Runs (n)', 'X Yield', '1st-Pass', 'Audited VV'],
		report.points.map((p) => [
			p.displayName,
			p.archetype,
			String(p.nEvaluated),
			p.xValue.toFixed(2),
			`${p.firstPassGateRatePct.toFixed(1)}%`,
			p.totalAuditedVv.toFixed(1),
		])
	);
	if (report.lowSampleBench.length > 0) {
		console.log(
			`Low-Sample Bench (n < 5): ${report.lowSampleBench.map((b) => `${b.personaId}(${b.nEvaluated})`).join(', ')}`
		);
	}
}

export async function crewAnalyticsChemistry(options: AnalyticsOptions): Promise<void> {
	const report = await fetchAnalytics<CrewChemistryReport>('analyticsChemistry', options);
	if (emitJsonIfRequested(options, report)) return;

	console.log(
		`Crew Chemistry Matrix (${report.scope.horizon}, ${report.cells.length} directed pairs)`
	);
	if (report.scope.enclaveIsolationNotice) {
		console.log(`Scope: ${report.scope.enclaveIsolationNotice}`);
	}
	if (report.cells.length === 0) {
		return console.log('No directed Writer x Verifier pairs recorded in this window.');
	}
	printCrewTable(
		['Writer -> Verifier', 'Slices', '1st-Pass', 'Cost/Slice', 'Signal'],
		report.cells.map((c) => [
			`${c.writerPersonaId} -> ${c.verifierPersonaId}`,
			String(c.sharedSlices),
			c.pairFirstPassRatePct !== null ? `${c.pairFirstPassRatePct.toFixed(1)}%` : 'n/a',
			c.combinedCostPerAcceptedSliceUsd !== null
				? `$${c.combinedCostPerAcceptedSliceUsd.toFixed(2)}`
				: 'n/a',
			c.rubberStampBadge ?? c.sampleTier,
		])
	);
	if (report.bestDuo) {
		console.log(
			`Best Duo: ${report.bestDuo.writerPersonaId} -> ${report.bestDuo.verifierPersonaId} (${report.bestDuo.reason})`
		);
	}
}

export async function crewTrophies(
	persona: string,
	options: CrewCommonOptions & { enclave?: string }
): Promise<void> {
	const trophyCase = await callScopedCrew<CrewTrophyCase>('trophies', options, (ws) => ({
		personaId: persona.trim().toLowerCase(),
		...scopeParams(ws, { ...options, includeAllFlag: true }),
		sanitized: options.sanitized === true,
	}));
	if (emitJsonIfRequested(options, trophyCase)) return;

	console.log(
		`Crew Trophy Case for ${trophyCase.personaId} (${trophyCase.unlockedCount}/${trophyCase.totalCount} unlocked)`
	);
	printCrewTable(
		['Milestone', 'Status', 'Evidence', 'Receipts'],
		trophyCase.trophies.map((t) => [
			t.title,
			t.unlocked ? 'UNLOCKED' : `${Math.round(t.progressPct)}%`,
			t.summaryLine,
			String(t.proofIds.length),
		])
	);
}
