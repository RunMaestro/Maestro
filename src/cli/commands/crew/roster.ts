/**
 * Crew roster, audited dossiers, highlights, kudos, and banter CLI handlers.
 */

import type { CrewDossierExportResult } from '../../../shared/crew/ipc';
import type {
	CrewBanterEvent,
	CrewBanterKind,
	CrewBanterLevel,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDossier,
	CrewPersonaProfile,
	CrewSettings,
} from '../../../shared/crew/types';
import { resolveCliPath } from '../../utils/parse';
import {
	BANTER_KINDS,
	BANTER_LEVELS,
	callScopedCrew,
	emitJsonIfRequested,
	failUsage,
	normalizeCrewHorizon,
	normalizeCrewStamp,
	parseCrewIntOption,
	parseOptionalEnum,
	parseOptionalHorizon,
	parseOptionalWindowMode,
	printCrewTable,
	scopeParams,
	writeExportFile,
	type CrewCommonOptions,
} from './common';

function printHighlight(item: CrewContributionHighlight): void {
	console.log(
		`[${item.horizon.toUpperCase()}] ${item.title}${item.cisScore !== null ? ` (CIS ${item.cisScore})` : ''}`
	);
	console.log(`  ${item.summary}`);
}

function callRosterMutation(
	action: string,
	persona: string,
	extra: Record<string, unknown>,
	options: CrewCommonOptions
): Promise<CrewPersonaProfile> {
	return callScopedCrew<CrewPersonaProfile>('rosterAction', options, (ws) => ({
		action,
		personaId: persona.trim().toLowerCase(),
		...extra,
		...(ws.workspaceHash ? { scopeKey: ws.workspaceHash } : {}),
	}));
}

export async function crewRoster(
	options: CrewCommonOptions & { installedOnly?: boolean; squad?: string }
): Promise<void> {
	const roster = await callScopedCrew<CrewPersonaProfile[]>('roster', options, (ws) => ({
		...scopeParams(ws),
		installedOnly: options.installedOnly === true,
		...(options.squad ? { squad: options.squad } : {}),
	}));
	if (emitJsonIfRequested(options, roster)) return;
	if (roster.length === 0) return console.log('No Crew personas matched.');
	printCrewTable(
		['ID', 'Name', 'Squad', 'Roster', 'Status', 'Installed', 'Banter'],
		roster.map((p) => [
			p.id,
			p.nickname ? `${p.displayName} ("${p.nickname}")` : p.displayName,
			p.squad,
			p.hired ? 'hired' : 'benched',
			p.engagementStatus,
			p.installed ? 'yes' : 'no',
			p.banterLevel,
		])
	);
}

export async function crewDossier(
	persona: string | undefined,
	options: CrewCommonOptions & { horizon?: string; mode?: string }
): Promise<void> {
	if (!persona?.trim()) {
		failUsage('Missing <persona>. Example: maestro-cli crew dossier rainmaker', options);
	}
	const horizon = parseOptionalHorizon(options.horizon, options);
	const windowMode = parseOptionalWindowMode(options.mode, options);

	const dossier = await callScopedCrew<CrewDossier>('dossier', options, (ws) => ({
		personaId: persona.trim().toLowerCase(),
		...(horizon ? { horizon } : {}),
		...(windowMode ? { windowMode } : {}),
		...scopeParams(ws),
		sanitized: options.sanitized === true,
	}));
	if (emitJsonIfRequested(options, dossier)) return;

	const m = dossier.auditedMetrics;
	const targetHorizon = horizon ?? 'week';
	const hl = dossier.highlights[targetHorizon];
	console.log(
		`${dossier.profile.displayName} (${dossier.profile.handle}) - ${dossier.profile.squad}`
	);
	console.log(`  Audited VV:       ${m.totalAuditedVv.toFixed(2)}`);
	console.log(
		`  First-Pass Gate:  ${m.firstPassGateRatePct !== null ? `${m.firstPassGateRatePct.toFixed(1)}% (${m.firstPassGatePassedCount}/${m.firstPassGateEvaluatedCount})` : 'n/a'}`
	);
	console.log(`  VV / USD:         ${m.vvPerUsd !== null ? m.vvPerUsd.toFixed(2) : 'n/a'}`);
	console.log(
		`  Billable Tokens:  ${m.billableTokens.toLocaleString()} (Gross: ${m.grossTokens.toLocaleString()})`
	);
	console.log(`  Sample Tier:      ${m.sampleTier} (n=${m.verifiedRunsCount})`);
	console.log(
		`  Spotlight (${targetHorizon}): ${hl.title}${hl.cisScore !== null ? ` [CIS ${hl.cisScore}]` : ''} - ${hl.summary}`
	);
}

export async function crewDossierExport(
	persona: string,
	options: CrewCommonOptions & {
		output: string;
		format?: string;
		horizon?: string;
		mode?: string;
		includeBanter?: boolean;
	}
): Promise<void> {
	if (!options.output?.trim()) failUsage('Missing required --output <path>.', options);
	const resolvedOut = resolveCliPath(options.output);
	const format =
		parseOptionalEnum(
			options.format,
			(v): v is 'md' | 'json' => v === 'md' || v === 'json',
			'--format',
			'md or json',
			options
		) ?? (resolvedOut.toLowerCase().endsWith('.json') ? 'json' : 'md');
	const horizon = parseOptionalHorizon(options.horizon, options);
	const windowMode = parseOptionalWindowMode(options.mode, options);

	const result = await callScopedCrew<CrewDossierExportResult>('dossierExport', options, (ws) => ({
		personaId: persona.trim().toLowerCase(),
		...(horizon ? { horizon } : {}),
		...(windowMode ? { windowMode } : {}),
		...scopeParams(ws),
		format,
		includeBanter: options.includeBanter === true,
		sanitized: options.sanitized === true,
	}));

	const outputPath = writeExportFile(resolvedOut, result.content);
	if (
		emitJsonIfRequested(options, {
			success: true,
			outputPath,
			personaId: result.personaId,
			format: result.format,
			includeBanter: result.includeBanter,
			sanitized: result.sanitized,
			bytes: Buffer.byteLength(result.content, 'utf8'),
			generatedAtMs: result.generatedAtMs,
		})
	) {
		return;
	}
	console.log(`Exported ${result.personaId} dossier (${result.format}) to ${outputPath}`);
}

export async function crewHighlight(
	persona: string,
	options: CrewCommonOptions & {
		horizon?: string;
		mode?: string;
		refresh?: boolean;
		ai?: boolean;
	}
): Promise<void> {
	const horizon = parseOptionalHorizon(options.horizon, options);
	const windowMode = parseOptionalWindowMode(options.mode, options);

	if (options.refresh) {
		const refreshed = await callScopedCrew<CrewContributionHighlight>(
			'refreshHighlight',
			options,
			(ws) => ({
				personaId: persona.trim().toLowerCase(),
				horizon: horizon ?? 'week',
				...(windowMode ? { windowMode } : {}),
				ai: options.ai === true,
				...scopeParams(ws),
			})
		);
		if (emitJsonIfRequested(options, refreshed)) return;
		return printHighlight(refreshed);
	}

	const all = await callScopedCrew<Record<CrewContributionHorizon, CrewContributionHighlight>>(
		'highlights',
		options,
		(ws) => ({
			personaId: persona.trim().toLowerCase(),
			...(horizon ? { horizon } : {}),
			...(windowMode ? { windowMode } : {}),
			...scopeParams(ws),
			sanitized: options.sanitized === true,
		})
	);

	if (horizon) {
		const item = all[horizon];
		if (emitJsonIfRequested(options, item)) return;
		return printHighlight(item);
	}
	if (emitJsonIfRequested(options, all)) return;
	for (const h of ['day', 'week', 'month', 'quarter', 'year'] as const) {
		const item = all[h];
		console.log(
			`[${h.toUpperCase()}] ${item.title}${item.cisScore !== null ? ` (CIS ${item.cisScore})` : ''} - ${item.summary}`
		);
	}
}

export async function crewPinHighlight(
	persona: string,
	horizonRaw: string,
	candidateIdRaw: string,
	options: CrewCommonOptions & { mode?: string }
): Promise<void> {
	const horizon = normalizeCrewHorizon(horizonRaw);
	if (!horizon) {
		failUsage(
			`Invalid horizon "${horizonRaw}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
			options
		);
	}
	const windowMode = parseOptionalWindowMode(options.mode, options);
	const candidateId =
		candidateIdRaw.trim().toLowerCase() === 'clear' ? null : candidateIdRaw.trim();
	const profile = await callScopedCrew<CrewPersonaProfile>('rosterAction', options, (ws) => ({
		action: 'pinHighlight',
		personaId: persona.trim().toLowerCase(),
		horizon,
		candidateId,
		...(windowMode ? { windowMode } : {}),
		...(ws.workspaceScope ? { workspaceScope: ws.workspaceScope } : {}),
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		workspaceScopeKey: ws.workspaceScope === 'all' ? 'all' : (ws.workspaceHash ?? 'current'),
	}));
	if (
		emitJsonIfRequested(options, { success: true, personaId: profile.id, horizon, candidateId })
	) {
		return;
	}
	console.log(
		candidateId
			? `Pinned ${horizon} highlight for ${profile.displayName} to ${candidateId}.`
			: `Cleared pinned ${horizon} highlight for ${profile.displayName}.`
	);
}

export async function crewHireOrBench(
	action: 'hire' | 'bench',
	persona: string,
	options: CrewCommonOptions
): Promise<void> {
	const profile = await callRosterMutation(action, persona, {}, options);
	if (emitJsonIfRequested(options, profile)) return;
	console.log(`${action === 'hire' ? 'Hired' : 'Benched'} ${profile.displayName} (${profile.id}).`);
}

export async function crewAlterEgo(
	persona: string,
	variant: string,
	options: CrewCommonOptions
): Promise<void> {
	const profile = await callRosterMutation(
		'setAlterEgo',
		persona,
		{ alterEgoId: variant.trim() },
		options
	);
	if (emitJsonIfRequested(options, profile)) return;
	console.log(
		`Set alter-ego for ${profile.displayName} to ${profile.activeAlterEgoId ?? variant}.`
	);
}

export async function crewNickname(
	persona: string,
	name: string,
	options: CrewCommonOptions
): Promise<void> {
	const nickname = name.trim().toLowerCase() === 'clear' ? null : name.trim();
	const profile = await callRosterMutation('setNickname', persona, { nickname }, options);
	if (emitJsonIfRequested(options, profile)) return;
	console.log(
		nickname
			? `Set nickname for ${profile.displayName} to "${profile.nickname}".`
			: `Cleared nickname for ${profile.displayName}.`
	);
}

export async function crewKudos(
	persona: string,
	note: string,
	options: CrewCommonOptions & { stamp?: string; task?: string; taskTitle?: string }
): Promise<void> {
	let stamp: 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted' | undefined;
	if (options.stamp !== undefined) {
		const parsed = normalizeCrewStamp(options.stamp);
		if (!parsed) {
			failUsage(
				`Invalid --stamp "${options.stamp}". Use mvp, needs-coffee, on-watch, or promoted.`,
				options
			);
		}
		stamp = parsed;
	}
	const taskId = options.task?.trim() || undefined;
	const taskTitle = options.taskTitle?.trim() || undefined;
	const profile = await callScopedCrew<CrewPersonaProfile>('rosterAction', options, (ws) => ({
		action: 'kudos',
		personaId: persona.trim().toLowerCase(),
		note,
		...(stamp ? { stamp } : {}),
		...(taskId ? { taskId } : {}),
		...(taskTitle ? { taskTitle } : {}),
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
	}));
	if (
		emitJsonIfRequested(options, {
			success: true,
			profile,
			stamp: stamp ?? null,
			...(taskId ? { taskId } : {}),
			...(taskTitle ? { taskTitle } : {}),
			nonVvBadge: true,
		})
	) {
		return;
	}
	const taskSuffix = taskTitle ? ` for "${taskTitle}"` : taskId ? ` (task ${taskId})` : '';
	console.log(
		`Recorded non-VV kudos for ${profile.displayName}${stamp ? ` [${stamp}]` : ''}${taskSuffix}.`
	);
}

export async function crewBanter(
	persona: string,
	options: CrewCommonOptions & { kind?: string; target?: string; ai?: boolean; message?: string }
): Promise<void> {
	const userMessage = options.message?.trim() || undefined;
	const kind =
		parseOptionalEnum(
			options.kind,
			(v): v is CrewBanterKind => BANTER_KINDS.has(v as CrewBanterKind),
			'--kind',
			'poke, roast, hype, pip, or watercooler',
			options
		) ?? (userMessage ? 'watercooler' : 'poke');
	const event = await callScopedCrew<CrewBanterEvent>('banter', options, (ws) => ({
		kind,
		personaId: persona.trim().toLowerCase(),
		...(options.target ? { targetPersonaId: options.target.trim().toLowerCase() } : {}),
		...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		ai: options.ai === true,
		...(userMessage ? { userMessage } : {}),
	}));
	if (emitJsonIfRequested(options, event)) return;
	console.log(`[${event.kind.toUpperCase()} | Non-VV] ${event.personaId}: ${event.reply}`);
}

export async function crewWatercooler(
	options: CrewCommonOptions & { persona?: string; limit?: string }
): Promise<void> {
	const limit = parseCrewIntOption(options.limit, '--limit', options, { min: 1 });
	const events = await callScopedCrew<CrewBanterEvent[]>('banterHistory', options, () => ({
		...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
		...(limit !== undefined ? { limit } : {}),
	}));
	if (emitJsonIfRequested(options, events)) return;
	if (events.length === 0) return console.log('No watercooler banter recorded yet.');
	for (const ev of events) console.log(`[${ev.kind}] ${ev.personaId}: ${ev.reply}`);
}

export async function crewBanterLevel(
	levelRaw: string | undefined,
	options: CrewCommonOptions & { persona?: string }
): Promise<void> {
	if (!levelRaw) {
		const settings = await callScopedCrew<CrewSettings>('settingsGet', options, () => ({}));
		if (emitJsonIfRequested(options, { banterLevel: settings.defaultBanterLevel })) return;
		return console.log(`Banter level: ${settings.defaultBanterLevel}`);
	}

	const level = parseOptionalEnum(
		levelRaw,
		(v): v is CrewBanterLevel => BANTER_LEVELS.has(v as CrewBanterLevel),
		'banter level',
		'off, playful, or unhinged-lite',
		options
	)!;

	if (options.persona) {
		const profile = await callRosterMutation(
			'setBanterLevel',
			options.persona,
			{ banterLevel: level },
			options
		);
		if (emitJsonIfRequested(options, profile)) return;
		return console.log(`Set banter level for ${profile.displayName} to ${profile.banterLevel}.`);
	}

	const settings = await callScopedCrew<CrewSettings>('settingsSet', options, () => ({
		defaultBanterLevel: level,
	}));
	if (emitJsonIfRequested(options, settings)) return;
	console.log(`Set default Crew banter level to ${settings.defaultBanterLevel}.`);
}
