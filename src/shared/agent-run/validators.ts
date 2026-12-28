import { isFiniteNumber, isNonEmptyString, isRecord as isPlainObject } from '../typeGuards';
import { readOptionalFields, type OptionalFieldValidator } from '../objectValidation';
import {
	AGENT_RUN_CHECK_STATUSES,
	AGENT_RUN_MERGE_STATUSES,
	AGENT_RUN_REVIEW_SEVERITIES,
	AGENT_RUN_REVIEW_STATUSES,
	AGENT_RUN_STATUSES,
	type AgentRun,
	type AgentRunArtifact,
	type AgentRunCheck,
	type AgentRunEvent,
	type AgentRunFile,
	type AgentRunMergeOutcome,
	type AgentRunPullRequest,
	type AgentRunReviewFinding,
	type AgentRunSummary,
	type AgentRunProvider,
	type AgentRunStatus,
} from './types';
import { touchedFileTotal } from './bounds';

const AGENT_RUN_STATUS_SET: ReadonlySet<string> = new Set(AGENT_RUN_STATUSES);
const AGENT_RUN_CHECK_STATUS_SET: ReadonlySet<string> = new Set(AGENT_RUN_CHECK_STATUSES);
const AGENT_RUN_REVIEW_SEVERITY_SET: ReadonlySet<string> = new Set(AGENT_RUN_REVIEW_SEVERITIES);
const AGENT_RUN_REVIEW_STATUS_SET: ReadonlySet<string> = new Set(AGENT_RUN_REVIEW_STATUSES);
const AGENT_RUN_MERGE_STATUS_SET: ReadonlySet<string> = new Set(AGENT_RUN_MERGE_STATUSES);

const ARTIFACT_OPTIONAL_FIELDS: Partial<Record<keyof AgentRunArtifact, OptionalFieldValidator>> = {
	name: 'string',
	path: 'string',
	url: 'string',
	kind: 'string',
	metadata: 'record',
};

const CHECK_OPTIONAL_FIELDS: Partial<Record<keyof AgentRunCheck, OptionalFieldValidator>> = {
	command: 'string',
	startedAt: 'number',
	completedAt: 'number',
	url: 'string',
	summary: 'string',
	metadata: 'record',
};

const REVIEW_FINDING_OPTIONAL_FIELDS: Partial<
	Record<keyof AgentRunReviewFinding, OptionalFieldValidator>
> = {
	file: 'string',
	line: 'number',
	confidence: 'number',
	suggestedFix: 'string',
	metadata: 'record',
};

const PULL_REQUEST_OPTIONAL_FIELDS: Partial<
	Record<keyof AgentRunPullRequest, OptionalFieldValidator>
> = {
	number: 'number',
	url: 'string',
	state: 'string',
	mergeable: 'boolean',
	headBranch: 'string',
	baseBranch: 'string',
	metadata: 'record',
};

const MERGE_OUTCOME_OPTIONAL_FIELDS: Partial<
	Record<keyof AgentRunMergeOutcome, OptionalFieldValidator>
> = {
	commit: 'string',
	error: 'string',
	metadata: 'record',
};

const AGENT_RUN_OPTIONAL_FIELDS: Partial<Record<keyof AgentRun, OptionalFieldValidator>> = {
	model: 'string',
	agentId: 'string',
	agentName: 'string',
	sessionId: 'string',
	tabId: 'string',
	cwd: 'string',
	repo: 'string',
	worktreePath: 'string',
	branch: 'string',
	baseBranch: 'string',
	prompt: 'string',
	permissions: 'record',
	policy: 'record',
	usage: 'record',
	nextAction: 'string',
	source: 'string',
	metadata: 'record',
};

const AGENT_RUN_EVENT_OPTIONAL_FIELDS: Partial<
	Record<keyof AgentRunEvent, OptionalFieldValidator>
> = {
	message: 'string',
	seq: 'number',
	data: 'record',
	metadata: 'record',
};

function isAgentRunStatus(value: unknown): value is AgentRunStatus {
	return typeof value === 'string' && AGENT_RUN_STATUS_SET.has(value);
}

function validateArtifact(
	raw: unknown,
	options: { strictOptional: boolean }
): AgentRunArtifact | null {
	if (!isPlainObject(raw)) return null;
	const optional = readOptionalFields<AgentRunArtifact>(
		raw,
		ARTIFACT_OPTIONAL_FIELDS,
		options.strictOptional
	);
	return optional ? { ...optional } : null;
}

function validateCheck(raw: unknown, options: { strictOptional: boolean }): AgentRunCheck | null {
	if (!isPlainObject(raw)) return null;
	if (!isNonEmptyString(raw.name)) return null;
	if (typeof raw.status !== 'string' || !AGENT_RUN_CHECK_STATUS_SET.has(raw.status)) return null;
	const optional = readOptionalFields<AgentRunCheck>(
		raw,
		CHECK_OPTIONAL_FIELDS,
		options.strictOptional
	);
	if (!optional) return null;
	return {
		name: raw.name,
		status: raw.status as AgentRunCheck['status'],
		...optional,
	};
}

function validateReviewFinding(
	raw: unknown,
	options: { strictOptional: boolean }
): AgentRunReviewFinding | null {
	if (!isPlainObject(raw)) return null;
	if (typeof raw.severity !== 'string' || !AGENT_RUN_REVIEW_SEVERITY_SET.has(raw.severity))
		return null;
	if (!isNonEmptyString(raw.category)) return null;
	if (!isNonEmptyString(raw.message)) return null;
	if (typeof raw.status !== 'string' || !AGENT_RUN_REVIEW_STATUS_SET.has(raw.status)) return null;
	const optional = readOptionalFields<AgentRunReviewFinding>(
		raw,
		REVIEW_FINDING_OPTIONAL_FIELDS,
		options.strictOptional
	);
	if (!optional) return null;
	return {
		severity: raw.severity as AgentRunReviewFinding['severity'],
		category: raw.category,
		message: raw.message,
		status: raw.status as AgentRunReviewFinding['status'],
		...optional,
	};
}

function validatePullRequest(
	raw: unknown,
	options: { strictOptional: boolean }
): AgentRunPullRequest | undefined {
	if (!isPlainObject(raw)) return undefined;
	const optional = readOptionalFields<AgentRunPullRequest>(
		raw,
		PULL_REQUEST_OPTIONAL_FIELDS,
		options.strictOptional
	);
	return optional ? { ...optional } : undefined;
}

function validateMergeOutcome(
	raw: unknown,
	options: { strictOptional: boolean }
): AgentRunMergeOutcome | undefined {
	if (!isPlainObject(raw)) return undefined;
	if (typeof raw.status !== 'string' || !AGENT_RUN_MERGE_STATUS_SET.has(raw.status))
		return undefined;
	const optional = readOptionalFields<AgentRunMergeOutcome>(
		raw,
		MERGE_OUTCOME_OPTIONAL_FIELDS,
		options.strictOptional
	);
	if (!optional) return undefined;
	return {
		status: raw.status as AgentRunMergeOutcome['status'],
		...optional,
	};
}

function validateRequiredArray(raw: Record<string, unknown>, key: string): unknown[] | null {
	const value = raw[key];
	return Array.isArray(value) ? value : null;
}

function validateAgentRunWithOptions(
	raw: unknown,
	options: { strictChildren: boolean }
): AgentRun | null {
	if (!isPlainObject(raw)) return null;
	if (!isNonEmptyString(raw.id)) return null;
	if (!isFiniteNumber(raw.createdAt)) return null;
	if (!isFiniteNumber(raw.updatedAt)) return null;
	if (!isNonEmptyString(raw.provider)) return null;
	if (!isAgentRunStatus(raw.status)) return null;

	const rawArtifacts = validateRequiredArray(raw, 'artifacts');
	const rawTouchedFiles = validateRequiredArray(raw, 'touchedFiles');
	const rawChecks = validateRequiredArray(raw, 'checks');
	const rawReviews = validateRequiredArray(raw, 'reviews');
	if (!rawArtifacts || !rawTouchedFiles || !rawChecks || !rawReviews) return null;
	const childOptions = { strictOptional: options.strictChildren };

	const artifacts = rawArtifacts.flatMap((artifact) => {
		const validated = validateArtifact(artifact, childOptions);
		return validated ? [validated] : [];
	});
	const touchedFiles = rawTouchedFiles.filter(isNonEmptyString);
	const checks = rawChecks.flatMap((check) => {
		const validated = validateCheck(check, childOptions);
		return validated ? [validated] : [];
	});
	const reviews = rawReviews.flatMap((review) => {
		const validated = validateReviewFinding(review, childOptions);
		return validated ? [validated] : [];
	});
	if (
		options.strictChildren &&
		(artifacts.length !== rawArtifacts.length ||
			touchedFiles.length !== rawTouchedFiles.length ||
			checks.length !== rawChecks.length ||
			reviews.length !== rawReviews.length)
	) {
		return null;
	}

	const optional = readOptionalFields<AgentRun>(
		raw,
		{
			...AGENT_RUN_OPTIONAL_FIELDS,
			pullRequest: (value) => validatePullRequest(value, childOptions),
			merge: (value) => validateMergeOutcome(value, childOptions),
		},
		options.strictChildren
	);
	if (!optional) return null;

	return {
		id: raw.id,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
		provider: raw.provider as AgentRunProvider,
		status: raw.status,
		artifacts,
		touchedFiles,
		checks,
		reviews,
		...optional,
	};
}

export function validateAgentRun(raw: unknown): AgentRun | null {
	return validateAgentRunWithOptions(raw, { strictChildren: false });
}

export function validateAgentRunStrict(raw: unknown): AgentRun | null {
	return validateAgentRunWithOptions(raw, { strictChildren: true });
}

function validateAgentRunEventWithOptions(
	raw: unknown,
	options: { strictOptional: boolean }
): AgentRunEvent | null {
	if (!isPlainObject(raw)) return null;
	if (!isNonEmptyString(raw.id)) return null;
	if (!isNonEmptyString(raw.runId)) return null;
	if (!isFiniteNumber(raw.timestamp)) return null;
	if (!isNonEmptyString(raw.type)) return null;
	if (raw.status !== undefined && !isAgentRunStatus(raw.status)) return null;

	const optional = readOptionalFields<AgentRunEvent>(
		raw,
		AGENT_RUN_EVENT_OPTIONAL_FIELDS,
		options.strictOptional
	);
	if (!optional) return null;

	return {
		id: raw.id,
		runId: raw.runId,
		timestamp: raw.timestamp,
		type: raw.type,
		...(raw.status !== undefined ? { status: raw.status } : {}),
		...optional,
	};
}

export function validateAgentRunEvent(raw: unknown): AgentRunEvent | null {
	return validateAgentRunEventWithOptions(raw, { strictOptional: false });
}

export function validateAgentRunEventStrict(raw: unknown): AgentRunEvent | null {
	return validateAgentRunEventWithOptions(raw, { strictOptional: true });
}

export function validateAgentRunFile(raw: unknown): AgentRunFile {
	if (!isPlainObject(raw) || !Array.isArray(raw.runs)) {
		return { runs: [] };
	}

	return {
		runs: raw.runs.flatMap((run) => {
			const validated = validateAgentRun(run);
			return validated ? [validated] : [];
		}),
	};
}

export function validateAgentRunEvents(rawLines: string[]): AgentRunEvent[] {
	return rawLines.flatMap((line) => {
		const trimmed = line.trim();
		if (trimmed.length === 0) return [];

		try {
			const parsed = JSON.parse(trimmed) as unknown;
			const event = validateAgentRunEvent(parsed);
			return event ? [event] : [];
		} catch {
			return [];
		}
	});
}

export function summarizeAgentRun(run: AgentRun): AgentRunSummary {
	const countChecks = (status: AgentRunCheck['status']): number =>
		run.checks.filter((check) => check.status === status).length;
	const countReviews = (predicate: (review: AgentRunReviewFinding) => boolean): number =>
		run.reviews.filter(predicate).length;

	const summary: AgentRunSummary = {
		id: run.id,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
		provider: run.provider,
		status: run.status,
		touchedFileCount: touchedFileTotal(run),
		artifactCount: run.artifacts.length,
		checkCount: run.checks.length,
		pendingCheckCount: countChecks('pending'),
		runningCheckCount: countChecks('running'),
		passedCheckCount: countChecks('passed'),
		failedCheckCount: countChecks('failed'),
		skippedCheckCount: countChecks('skipped'),
		reviewFindingCount: run.reviews.length,
		openReviewFindingCount: countReviews((r) => r.status === 'open'),
		fixedReviewFindingCount: countReviews((r) => r.status === 'fixed'),
		dismissedReviewFindingCount: countReviews((r) => r.status === 'dismissed'),
		criticalReviewFindingCount: countReviews((r) => r.severity === 'critical'),
		highReviewFindingCount: countReviews((r) => r.severity === 'high'),
	};

	if (run.model !== undefined) summary.model = run.model;
	if (run.agentName !== undefined) summary.agentName = run.agentName;
	if (run.branch !== undefined) summary.branch = run.branch;
	if (run.baseBranch !== undefined) summary.baseBranch = run.baseBranch;
	if (run.pullRequest?.url !== undefined) summary.pullRequestUrl = run.pullRequest.url;

	return summary;
}
