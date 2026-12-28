/**
 * Operational Control Loop & Cost Brake operations extracted from `CrewService`:
 * pushback listing/collection/resolution/timeout reconciliation, posture overrides,
 * pre-flight squad drafts, live meter/watchdog evaluation, and notification mirroring.
 *
 * 100% Electron-free.
 */

import { isValidCrewPersonaId, normalizeCrewPostureAutonomy } from '../../../shared/crew/constants';
import {
	buildCrewHandleResolverContext,
	findBoardBriefCaseInsensitive,
	resolveCrewHandleToPersonaId,
} from '../../../shared/crew/handleResolver';
import type {
	CrewDraftSquadRequest,
	CrewMeterRequest,
	CrewPostureGetRequest,
	CrewPostureSetRequest,
	CrewPushbackListRequest,
	CrewWatchdogAckRequest,
	CrewWatchdogAckResult,
} from '../../../shared/crew/ipc';
import type {
	CrewBurnAnomalyAlert,
	CrewMeterSnapshot,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewPushbackSeverity,
	CrewPushbackStatus,
	CrewSquadDraft,
} from '../../../shared/crew/types';
import { isRecord } from '../../../shared/typeGuards';
import type {
	WatchdogBaselineSample,
	WatchdogEvaluateTurnInput,
	WatchdogEvaluationResult,
} from '../anomaly-watchdog';
import {
	buildPushbackStatusArgv,
	buildScrubbedCrewCliEnv,
	defaultCrewCliExecRunner,
	resolveCrewBinary,
	type CrewCliTimeoutReconcileResult,
	type CrewCliTimeoutReconcileStatus,
} from '../crew-cli-bridge';
import { resolveCrewConfigDir, type CrewLedgerSnapshot } from '../crew-ledger-types';
import { redactCrewText } from '../dlp-redactor';
import { extractReadOnlyPostureBadges } from '../roster-service';
import type { HistoricalSliceWeightSample } from '../squad-draft-service';
import type { CrewServiceContext } from './crew-service-context';

/**
 * Authoritative timeout reconciliation probe used by `CrewCliBridge`.
 * Refreshes local workspace/ledger state and queries `crew --json mission status --card=<id>`
 * read-only, releasing a timeout block ONLY when the external authoritative status confirms
 * the card is still open / uncommitted. Keeps ambiguous or unreachable outcomes fail-closed.
 */
export async function probeAuthoritativePushbackTimeoutStatusOp(
	ctx: CrewServiceContext,
	configDir: string | undefined,
	pushbackId: string,
	_timedOutAtMs: number,
	workspaceId?: string
): Promise<CrewCliTimeoutReconcileStatus> {
	try {
		ctx.setCachedLedger(ctx.readLedgerSnapshot(null));
		ctx.collectWorkspaceRuntimeData();
	} catch {
		// Continue to authoritative CLI probe if local refresh fails
	}

	const allMatchingIdCards = collectPushbackItemsOp(ctx, {
		includeResolved: true,
		workspaceScope: 'all',
	}).filter((item) => item.pushbackId === pushbackId);
	const matchingCards = allMatchingIdCards.filter(
		(item) => !workspaceId || item.workspaceHash === workspaceId
	);
	if (matchingCards.some((item) => item.status !== 'open')) {
		return 'committed';
	}

	const distinctWorkspacesForId = new Set(
		allMatchingIdCards.map((item) => item.workspaceHash).filter(Boolean)
	);
	const isMultiWorkspaceCardId = distinctWorkspacesForId.size > 1;

	const binaryCheck = resolveCrewBinary(ctx.crewBinaryPath);
	if (!binaryCheck.ok || !binaryCheck.resolvedPath) {
		return 'unknown';
	}

	const effectiveConfigDir = resolveCrewConfigDir(configDir);
	const runner = ctx.cliBridgeExecRunner ?? defaultCrewCliExecRunner;
	const res = await runner(
		binaryCheck.resolvedPath,
		buildPushbackStatusArgv(pushbackId, workspaceId),
		{
			env: buildScrubbedCrewCliEnv(effectiveConfigDir),
			timeoutMs: 5_000,
			maxBuffer: 64 * 1024,
			shell: false,
		}
	);
	if (res.timedOut || res.notFound || res.exitCode !== 0) {
		return 'unknown';
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout.trim());
	} catch {
		return 'unknown';
	}
	if (!isRecord(parsed)) {
		return 'unknown';
	}
	const rec = parsed;
	const cardObj = isRecord(rec.card) ? rec.card : isRecord(rec.pushback) ? rec.pushback : rec;

	const rawRespWorkspace =
		typeof cardObj.workspaceHash === 'string'
			? cardObj.workspaceHash
			: typeof cardObj.workspaceId === 'string'
				? cardObj.workspaceId
				: typeof cardObj.workspace === 'string'
					? cardObj.workspace
					: typeof rec.workspaceHash === 'string'
						? rec.workspaceHash
						: typeof rec.workspaceId === 'string'
							? rec.workspaceId
							: typeof rec.workspace === 'string'
								? rec.workspace
								: '';
	const respWorkspace = rawRespWorkspace.trim();
	if (workspaceId && respWorkspace && respWorkspace !== workspaceId) {
		return 'unknown';
	}
	if (isMultiWorkspaceCardId && (!workspaceId || respWorkspace !== workspaceId)) {
		// Multiple workspaces share this card ID; do not treat an unscoped CLI status
		// response as authoritative for releasing or confirming this workspace's timeout.
		return 'unknown';
	}

	if (rec.committed === true) {
		return 'committed';
	}
	if (rec.committed === false) {
		return 'not_committed';
	}
	const statusVal = typeof cardObj.status === 'string' ? cardObj.status.trim().toLowerCase() : '';
	if (statusVal === 'open' || statusVal === 'pending') {
		return 'not_committed';
	}
	if (
		statusVal === 'approved' ||
		statusVal === 'overridden' ||
		statusVal === 'guidance_sent' ||
		statusVal === 'resolved' ||
		statusVal === 'closed' ||
		statusVal === 'deferred'
	) {
		return 'committed';
	}
	return 'unknown';
}

/**
 * Build a validated pre-flight squad draft with `Estimated Relative Weight`
 * and visible host-templated `[CREW-DRAFT]` prompt preamble.
 */
export function draftSquadOp(
	ctx: CrewServiceContext,
	req: CrewDraftSquadRequest = {}
): CrewSquadDraft {
	ctx.requireCrew();
	ctx.ensureCacheOpen();

	const cachedWorkspaces = ctx.getCachedWorkspaces();
	const workspaceId = req.workspaceHash ?? cachedWorkspaces[0]?.workspaceHash ?? 'default';
	const effectivePosture = getPostureOp(ctx, { workspaceId });

	const historicalSlices: HistoricalSliceWeightSample[] = [];
	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceHash ? 'current' : 'all',
	});
	for (const personaResult of Object.values(unified.byPersona)) {
		for (const candidate of personaResult.candidates) {
			if (candidate.billableTokens > 0) {
				historicalSlices.push({
					personaId: candidate.personaId,
					billableTokens: candidate.billableTokens,
					costUsd: candidate.costUsd,
					timestampMs: candidate.timestampMs,
					retryChurn: candidate.retryCount > 0,
					reviewRounds: Math.max(1, candidate.retryCount + 1),
				});
			}
		}
	}

	const settings = ctx.readSettingsInternal();
	const draft = ctx.squadDraftService.createDraft({
		presetId: req.presetId,
		personas: req.personas,
		alterEgoSelections: req.alterEgoSelections,
		rigorOverrides: req.rigorOverrides ?? effectivePosture.personaRigorOverrides,
		autonomy: req.autonomy ?? effectivePosture.autonomy,
		verificationMode: req.verificationMode,
		expectedWaves: req.expectedWaves,
		targetMode: req.targetMode,
		workspaceHash: req.workspaceHash,
		historicalSlices,
		customDirectiveTemplate: settings.powerUserMode ? settings.customDraftDirectiveTemplate : null,
		nowMs: ctx.now(),
	});

	return ctx.scrub(draft, false);
}

export function collectPushbackItemsOp(
	ctx: CrewServiceContext,
	req: CrewPushbackListRequest = {},
	requestedEnclaveId: string | null = null,
	ledgerOverride?: CrewLedgerSnapshot | null
): CrewPushbackItem[] {
	const settings = ctx.readSettingsInternal();
	const effectiveScope = req.workspaceScope ?? settings.workspaceScope;
	const targetWs = (req.workspaceHash ?? '').trim();
	// Fail closed when `workspaceScope === 'current'` and no `workspaceHash` is provided,
	// preventing cross-workspace pushback leakage.
	if (effectiveScope === 'current' && !targetWs) {
		return [];
	}
	const ledger = ledgerOverride ?? ctx.getLedgerForCompartment(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const items: CrewPushbackItem[] = [];
	const handleResolverCtx = buildCrewHandleResolverContext({
		knownPersonas: ctx.loadKnownPersonaDescriptors(),
	});

	for (const ws of allowedWorkspaces) {
		if (effectiveScope === 'current' && ws.workspaceHash !== targetWs) continue;
		for (const board of ws.boards) {
			const taskId = `${ws.workspaceHash}:${board.slug}`;
			for (const post of board.posts) {
				const hasPushbackTag = post.wireTags.some((tag) => tag.toUpperCase().includes('PUSHBACK'));
				if (!hasPushbackTag) continue;

				const idMatch = /\bid=([A-Za-z0-9][A-Za-z0-9._:-]{0,63})\b/.exec(post.body);
				const pushbackId = idMatch
					? idMatch[1]
					: `PB-${board.slug}-${post.postNumber}`.slice(0, 64);

				const lowerBody = post.body.toLowerCase();
				const severityAttrMatch = /\bseverity=([a-z][a-z0-9_-]{0,31})\b/i.exec(post.body);
				const severityAttr = severityAttrMatch?.[1]?.toLowerCase() ?? null;
				const safeGateHardBlock =
					severityAttr === 'hard-block' ||
					severityAttr === 'hard_block' ||
					lowerBody.includes('safegate') ||
					lowerBody.includes('safe_gate') ||
					lowerBody.includes('hard-block') ||
					lowerBody.includes('hard_block');
				const severity: CrewPushbackSeverity = safeGateHardBlock
					? 'hard-block'
					: severityAttr === 'strategic' || lowerBody.includes('strategic')
						? 'strategic'
						: 'critical';

				const brief = findBoardBriefCaseInsensitive(board.briefs, post.from);
				const resolvedPersona = resolveCrewHandleToPersonaId(post.from, {
					briefPersonaName: brief?.personaName ?? null,
					context: handleResolverCtx,
				});
				const rawFrom = post.from.trim().toLowerCase();
				const personaId = resolvedPersona ?? (isValidCrewPersonaId(rawFrom) ? rawFrom : 'edgelord');

				const journal = ctx.cacheDb.isOpen()
					? ctx.cacheDb.getLatestDecisionForPushback(pushbackId, ws.workspaceHash)
					: null;
				const status: CrewPushbackStatus = journal
					? journal.action === 'approve'
						? 'approved'
						: journal.action === 'override'
							? 'overridden'
							: 'guidance_sent'
					: 'open';

				if (!req.includeResolved && status !== 'open') continue;

				const lines = post.body
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean);
				const summaryLine =
					lines.find((l) => !l.startsWith('[')) ?? lines[0] ?? 'Crew pushback raised.';

				items.push({
					pushbackId,
					taskId,
					effortId: board.slug,
					workspaceHash: ws.workspaceHash,
					workspaceLabel: ws.workspaceLabel,
					personaId,
					severity,
					safeGateHardBlock,
					title: `${personaId} pushback (${board.slug} #${post.postNumber})`,
					askSummary: redactCrewText(summaryLine.slice(0, 240)).text,
					recommendedCall: safeGateHardBlock
						? 'Approve SafeGate block (non-overridable).'
						: 'Review evidence and Approve or Override with reason.',
					status,
					resolutionReason: journal?.reasonRedacted ?? null,
					resolutionSource: journal?.persistedTo ?? null,
					createdAtMs: post.timestampMs ?? board.updatedAtMs ?? ctx.now(),
					resolvedAtMs: journal?.createdAtMs ?? null,
				});
			}
		}
	}

	// Sort hard-block first, then critical, then strategic, then newest first
	const severityRank: Record<CrewPushbackSeverity, number> = {
		'hard-block': 0,
		critical: 1,
		strategic: 2,
	};
	return items.sort(
		(a, b) => severityRank[a.severity] - severityRank[b.severity] || b.createdAtMs - a.createdAtMs
	);
}

export function mirrorPushbackNotificationOp(
	ctx: CrewServiceContext,
	item: CrewPushbackItem
): void {
	if (!ctx.pushNotification) return;
	const dedupKey = `pushback:${item.pushbackId}`;
	if (ctx.notifiedEntities.has(dedupKey)) return;

	const isHardBlock = item.safeGateHardBlock || item.severity === 'hard-block';
	const title = redactCrewText(`Crew Pushback: ${item.personaId}`).text;
	const message = redactCrewText(item.askSummary.slice(0, 240)).text;
	ctx.pushNotification({
		id: `crew-pushback-${item.pushbackId}`,
		color: isHardBlock ? 'red' : 'orange',
		type: isHardBlock ? 'error' : 'warning',
		title,
		message,
		project: item.workspaceLabel,
		timestamp: ctx.now(),
		read: false,
		actionLabel: 'Review Pushback',
		actionUrl: `maestro://crew/stage?pushback=${encodeURIComponent(item.pushbackId)}`,
	});
	ctx.notifiedEntities.add(dedupKey);
}

export function mirrorWatchdogNotificationOp(
	ctx: CrewServiceContext,
	alert: CrewBurnAnomalyAlert
): void {
	if (!ctx.pushNotification) return;
	const dedupKey = `watchdog:${alert.alertId}`;
	if (ctx.notifiedEntities.has(dedupKey)) return;

	const isCritical = alert.severity === 'critical';
	const reasonText =
		alert.invLlm07Reason ??
		`Turn burned ${alert.observedTurnBillable.toLocaleString()} billable tokens (${alert.triggeredRules.join(', ')})`;
	ctx.pushNotification({
		id: `crew-watchdog-${alert.alertId}`,
		color: isCritical ? 'red' : 'yellow',
		type: isCritical ? 'error' : 'warning',
		title: redactCrewText(`Crew Watchdog: ${alert.personaId}`).text,
		message: redactCrewText(reasonText.slice(0, 240)).text,
		project: alert.workspaceId,
		timestamp: alert.emittedAtMs,
		read: false,
		actionLabel: 'Inspect Meter',
		actionUrl: `maestro://crew/stage?watchdog=${encodeURIComponent(alert.alertId)}`,
	});
	ctx.notifiedEntities.add(dedupKey);
}

export function listPushbacksOp(
	ctx: CrewServiceContext,
	req: CrewPushbackListRequest = {}
): CrewPushbackItem[] {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.ensureFreshWorkspaceData();
	const items = collectPushbackItemsOp(ctx, req);
	for (const item of items) {
		if (item.status === 'open') {
			mirrorPushbackNotificationOp(ctx, item);
		}
	}
	return ctx.scrub(items, false);
}

export async function resolvePushbackOp(
	ctx: CrewServiceContext,
	req: CrewPushbackResolveRequest,
	actor = 'human-desktop'
): Promise<CrewPushbackReceipt> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.ensureFreshWorkspaceData(true);
	const receipt = await ctx.getCliBridge().resolvePushback(req, actor);
	if (receipt.ok) {
		ctx.scheduleDelta({
			kind: 'pushback_updated',
			taskId: receipt.item?.taskId,
			personaId: receipt.item?.personaId,
		});
	}
	return ctx.scrub(receipt, false);
}

export async function reconcilePushbackTimeoutOp(
	ctx: CrewServiceContext,
	pushbackId: string,
	workspaceHash?: string | null
): Promise<CrewCliTimeoutReconcileResult> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	return ctx.getCliBridge().reconcileUnresolvedTimeout(pushbackId, undefined, workspaceHash);
}

export function getPostureOp(
	ctx: CrewServiceContext,
	req: CrewPostureGetRequest = {}
): CrewPostureConfig {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const cachedWorkspaces = ctx.getCachedWorkspaces();
	const workspaceId =
		(req.workspaceId ?? '').trim() || cachedWorkspaces[0]?.workspaceHash || 'default';
	const matchingWs =
		cachedWorkspaces.find((w) => w.workspaceHash === workspaceId) ?? cachedWorkspaces[0];
	const readOnlyBadges = extractReadOnlyPostureBadges(matchingWs?.sidecars ?? null, {
		autonomyLevel: ctx.readSettingsInternal().autonomyLevel,
	});
	const posture = ctx.getCliBridge().getPosture(workspaceId, {
		rigor: readOnlyBadges.rigorLevel,
		autonomy: normalizeCrewPostureAutonomy(readOnlyBadges.autonomyLevel, 'critical-only'),
		source: matchingWs?.sidecars?.crewConfig ? 'crew_workspace_policy' : 'default',
	});
	return ctx.scrub(posture, false);
}

export async function setPostureOp(
	ctx: CrewServiceContext,
	req: CrewPostureSetRequest,
	actor = 'human-desktop'
): Promise<CrewPostureConfig> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const cachedWorkspaces = ctx.getCachedWorkspaces();
	const workspaceId =
		(req.workspaceId ?? '').trim() || cachedWorkspaces[0]?.workspaceHash || 'default';
	const matchingWs =
		cachedWorkspaces.find((w) => w.workspaceHash === workspaceId) ?? cachedWorkspaces[0];
	const readOnlyBadges = extractReadOnlyPostureBadges(matchingWs?.sidecars ?? null, {
		autonomyLevel: ctx.readSettingsInternal().autonomyLevel,
	});
	const updated = await ctx.getCliBridge().setPosture(
		{
			workspaceId,
			personaId: req.personaId,
			rigor: req.rigor,
			autonomy: req.autonomy,
			clearOverride: req.clearOverride,
			actor,
		},
		{
			rigor: readOnlyBadges.rigorLevel,
			autonomy: normalizeCrewPostureAutonomy(readOnlyBadges.autonomyLevel, 'critical-only'),
			source: matchingWs?.sidecars?.crewConfig ? 'crew_workspace_policy' : 'default',
		}
	);
	ctx.scheduleDelta({
		kind: 'posture_updated',
		personaId: req.personaId,
	});
	return ctx.scrub(updated, false);
}

export function getMeterOp(ctx: CrewServiceContext, req: CrewMeterRequest = {}): CrewMeterSnapshot {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.anomalyWatchdog.evaluateStalls(ctx.now());
	const ledger = ctx.getLedgerForCompartment(null);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const filterWorkspace = req.workspaceScope === 'all' ? undefined : req.workspaceId;
	const meters = ctx.anomalyWatchdog
		.getMeters({
			workspaceId: filterWorkspace,
			personaId: req.personaId,
		})
		.filter((m) => ctx.isWorkspaceAllowedForCompartment(m.workspaceId, null, wsEnclaveMeta));
	const alerts = ctx.anomalyWatchdog
		.getAlerts({
			workspaceId: filterWorkspace,
			personaId: req.personaId,
			includeAcknowledged: req.includeAcknowledged === true,
		})
		.filter(
			(a) =>
				!a.enclaveId && ctx.isWorkspaceAllowedForCompartment(a.workspaceId, null, wsEnclaveMeta)
		);
	return ctx.scrub(
		{
			meters,
			alerts,
			updatedAtMs: ctx.now(),
		},
		false
	);
}

function collectWatchdogBaselineSamples(
	ctx: CrewServiceContext,
	workspaceId?: string
): WatchdogBaselineSample[] {
	const samples: WatchdogBaselineSample[] = [];
	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: workspaceId,
		workspaceScope: workspaceId ? 'current' : 'all',
	});
	for (const personaResult of Object.values(unified.byPersona)) {
		for (const c of personaResult.candidates) {
			if (c.billableTokens > 0) {
				samples.push({
					personaId: c.personaId,
					workspaceId: c.workspaceHash,
					billableTokens: c.billableTokens,
					timestampMs: c.timestampMs,
				});
			}
		}
	}
	return samples;
}

export function evaluateWatchdogTurnOp(
	ctx: CrewServiceContext,
	input: Omit<WatchdogEvaluateTurnInput, 'baselineSamples'> & {
		baselineSamples?: readonly WatchdogBaselineSample[];
	}
): WatchdogEvaluationResult {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const baselineSamples =
		input.baselineSamples ?? collectWatchdogBaselineSamples(ctx, input.workspaceId);
	const result = ctx.anomalyWatchdog.evaluateTurn({
		...input,
		baselineSamples,
	});
	if (result.alert) {
		mirrorWatchdogNotificationOp(ctx, result.alert);
		ctx.scheduleDelta({
			kind: 'anomaly_alert',
			personaId: result.alert.personaId,
			taskId: result.alert.runOrSliceKey,
		});
	}
	return result;
}

export function acknowledgeWatchdogAlertOp(
	ctx: CrewServiceContext,
	req: CrewWatchdogAckRequest
): CrewWatchdogAckResult {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const acknowledged = ctx.anomalyWatchdog.acknowledgeAlert(req.alertId, {
		runOrSliceKey: req.runOrSliceKey,
		personaId: req.personaId,
		workspaceId: req.workspaceId,
	});
	if (acknowledged) {
		ctx.scheduleDelta({
			kind: 'anomaly_alert',
			personaId: req.personaId,
			taskId: req.runOrSliceKey,
		});
	}
	return { acknowledged, alertId: req.alertId };
}
