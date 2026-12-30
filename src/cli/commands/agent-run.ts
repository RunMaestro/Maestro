import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import {
	AGENT_RUN_STATUSES,
	hasUntrustedReviewedCommit,
	isPianolaManagedRun,
	validateAgentRunStrict,
	type AgentRun,
	type AgentRunEvent,
	type AgentRunStatus,
} from '../../shared/agent-run';
import {
	CAMPAIGN_STATUSES,
	validateCampaignStrict,
	type Campaign,
	type CampaignStatus,
} from '../../shared/campaign';
import {
	appendAgentRunEvent,
	getAgentRun,
	getCampaign,
	listAgentRuns,
	listCampaigns,
	readAgentRunEvents,
	upsertAgentRun,
	upsertCampaign,
} from '../services/agent-run-store';
import { ExitCode, exitWith } from '../exit-codes';
import type { CliJsonOption } from '../types';

interface JsonFileOptions extends CliJsonOption {
	file?: string;
}

export interface AgentRunRecordOptions extends JsonFileOptions {}

export interface AgentRunAppendEventOptions extends CliJsonOption {
	type?: string;
	status?: string;
	message?: string;
}

export interface AgentRunListOptions extends CliJsonOption {
	status?: string;
	campaign?: string;
	limit?: string;
}

export type AgentRunShowOptions = CliJsonOption;

export interface CampaignRecordOptions extends JsonFileOptions {}

export interface CampaignListOptions extends CliJsonOption {
	status?: string;
	limit?: string;
}

export type CampaignShowOptions = CliJsonOption;

function emitJson(payload: Record<string, unknown>): void {
	console.log(JSON.stringify(payload, null, 2));
}

function fail(error: string, code: string): void {
	emitJson({ success: false, error, code });
	exitWith(ExitCode.GeneralError);
}

function runWithCodedError(code: string, fn: () => void): void {
	try {
		fn();
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), code);
	}
}

function readJsonFile(
	filePath: string | undefined
): { ok: true; value: unknown } | { ok: false; error: string; code: string } {
	if (!filePath) {
		return { ok: false, error: 'Missing required --file option', code: 'MISSING_FILE_OPTION' };
	}

	if (!existsSync(filePath)) {
		return { ok: false, error: `File not found: ${filePath}`, code: 'FILE_NOT_FOUND' };
	}

	try {
		return { ok: true, value: JSON.parse(readFileSync(filePath, 'utf8')) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `Invalid JSON in ${filePath}: ${message}`, code: 'INVALID_JSON' };
	}
}

function parseLimit(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw.trim())) {
		throw new Error(`Invalid --limit value: ${raw} (expected non-negative integer)`);
	}
	return Number(raw);
}

function parseAllowedStatus<T extends string>(
	raw: string | undefined,
	allowed: readonly T[]
): T | undefined {
	if (raw === undefined) return undefined;
	if (!allowed.includes(raw as T)) {
		throw new Error(`Invalid --status value: ${raw}`);
	}
	return raw as T;
}

function formatRunLine(run: AgentRun): string {
	const name = run.agentName ?? run.agentId ?? run.model ?? '';
	const detail = name ? `  ${name}` : '';
	return `${run.id}  ${run.status}  ${run.provider}${detail}`;
}

function formatCampaignLine(campaign: Campaign): string {
	return `${campaign.id}  ${campaign.status}  ${campaign.title}`;
}

function recordEntityFromFile<T extends { id: string; status: string }>(spec: {
	options: JsonFileOptions;
	validate: (value: unknown) => T | null;
	invalidMessage: string;
	errorCode: string;
	upsert: (entity: T) => T;
	jsonKey: string;
	label: string;
}): void {
	const loaded = readJsonFile(spec.options.file);
	if (!loaded.ok) {
		fail(loaded.error, loaded.code);
		return;
	}
	runWithCodedError(spec.errorCode, () => {
		const parsed = spec.validate(loaded.value);
		if (!parsed) throw new Error(spec.invalidMessage);
		const saved = spec.upsert(parsed);
		if (spec.options.json) {
			emitJson({ success: true, [spec.jsonKey]: saved });
		} else {
			console.log(`Recorded ${spec.label} ${saved.id} (${saved.status}).`);
		}
	});
}

export function agentRunRecord(options: AgentRunRecordOptions): void {
	recordEntityFromFile({
		options,
		validate: (value) => {
			const parsed = validateAgentRunStrict(value);
			if (!parsed) return null;
			const existing = getAgentRun(parsed.id);
			if (
				isPianolaManagedRun(parsed) ||
				isPianolaManagedRun(existing) ||
				hasUntrustedReviewedCommit(existing)
			) {
				throw new Error(
					'Pianola acceptance runs are written exclusively by the orchestrator; workers cannot record or overwrite acceptance verdicts.'
				);
			}
			if (hasUntrustedReviewedCommit(parsed)) {
				throw new Error(
					'Cannot manually set metadata.reviewedCommit; only Pianola validation and independent review may stamp reviewed commits.'
				);
			}
			return parsed;
		},
		invalidMessage: 'Agent run file must contain a valid agent run object',
		errorCode: 'INVALID_AGENT_RUN',
		upsert: (run) => upsertAgentRun(run, { rejectPianolaManaged: true }),
		jsonKey: 'run',
		label: 'agent run',
	});
}

export function agentRunAppendEvent(runId: string, options: AgentRunAppendEventOptions): void {
	runWithCodedError('INVALID_AGENT_RUN_EVENT', () => {
		if (!options.type || options.type.trim() === '') {
			throw new Error('Missing required --type option');
		}
		const existing = getAgentRun(runId);
		if (
			isPianolaManagedRun({ id: runId }) ||
			isPianolaManagedRun(existing) ||
			hasUntrustedReviewedCommit(existing)
		) {
			throw new Error(
				'Pianola acceptance runs are written exclusively by the orchestrator; workers cannot append events or change acceptance status.'
			);
		}
		const status = parseAllowedStatus<AgentRunStatus>(options.status, AGENT_RUN_STATUSES);
		const event: AgentRunEvent = {
			id: `evt_${randomUUID()}`,
			runId,
			timestamp: Date.now(),
			type: options.type,
			...(options.message !== undefined ? { message: options.message } : {}),
			...(status !== undefined ? { status } : {}),
		};
		const saved = appendAgentRunEvent(event, { rejectPianolaManaged: true });
		if (options.json) {
			emitJson({ success: true, event: saved });
		} else {
			console.log(`Appended ${saved.type} event to ${saved.runId}.`);
		}
	});
}

export function agentRunList(options: AgentRunListOptions): void {
	runWithCodedError('INVALID_AGENT_RUN_FILTER', () => {
		const status = parseAllowedStatus<AgentRunStatus>(options.status, AGENT_RUN_STATUSES);
		const limit = parseLimit(options.limit);
		const runs = listAgentRuns({
			...(status !== undefined ? { status } : {}),
			...(options.campaign !== undefined ? { campaignId: options.campaign } : {}),
			...(limit !== undefined ? { limit } : {}),
		});

		if (options.json) {
			emitJson({ success: true, runs });
			return;
		}
		if (runs.length === 0) {
			console.log('No agent runs found.');
			return;
		}
		for (const run of runs) console.log(formatRunLine(run));
	});
}

export function agentRunShow(runId: string, options: AgentRunShowOptions): void {
	runWithCodedError('AGENT_RUN_SHOW_FAILED', () => {
		const run = getAgentRun(runId);
		if (!run) {
			fail(`Agent run not found: ${runId}`, 'AGENT_RUN_NOT_FOUND');
			return;
		}
		const events = readAgentRunEvents(runId);
		if (options.json) {
			emitJson({ success: true, run, events });
			return;
		}
		console.log(formatRunLine(run));
		console.log(`Events: ${events.length}`);
	});
}

export function campaignRecord(options: CampaignRecordOptions): void {
	recordEntityFromFile({
		options,
		validate: validateCampaignStrict,
		invalidMessage: 'Campaign file must contain a valid campaign object',
		errorCode: 'INVALID_CAMPAIGN',
		upsert: upsertCampaign,
		jsonKey: 'campaign',
		label: 'campaign',
	});
}

export function campaignList(options: CampaignListOptions): void {
	runWithCodedError('INVALID_CAMPAIGN_FILTER', () => {
		const status = parseAllowedStatus<CampaignStatus>(options.status, CAMPAIGN_STATUSES);
		const limit = parseLimit(options.limit);
		const campaigns = listCampaigns({
			...(status !== undefined ? { status } : {}),
			...(limit !== undefined ? { limit } : {}),
		});

		if (options.json) {
			emitJson({ success: true, campaigns });
			return;
		}
		if (campaigns.length === 0) {
			console.log('No campaigns found.');
			return;
		}
		for (const campaign of campaigns) console.log(formatCampaignLine(campaign));
	});
}

export function campaignShow(campaignId: string, options: CampaignShowOptions): void {
	runWithCodedError('CAMPAIGN_SHOW_FAILED', () => {
		const campaign = getCampaign(campaignId);
		if (!campaign) {
			fail(`Campaign not found: ${campaignId}`, 'CAMPAIGN_NOT_FOUND');
			return;
		}
		if (options.json) {
			emitJson({ success: true, campaign });
			return;
		}
		console.log(formatCampaignLine(campaign));
		console.log(`Runs: ${campaign.runIds?.length ?? 0}  Tasks: ${campaign.tasks?.length ?? 0}`);
	});
}
