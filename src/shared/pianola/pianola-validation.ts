import type { AgentRunCheck } from '../agent-run/types';
import { stripAnsiCodes } from '../stringUtils';
import { isRecord, isStringArray } from '../typeGuards';
import type { PianolaTaskValidation } from './pianola-tasks';

export type PianolaValidationVerdict = 'verified' | 'failed' | 'unknown';

export interface PianolaSandboxObservation {
	observed: boolean;
	returncode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	error: string | null;
	policyViolation?: string;
	readOnlyWriteDetected?: boolean;
	outputTruncated?: boolean | { stdout?: boolean; stderr?: boolean };
}

export interface PianolaValidationBaseline {
	verdict: PianolaValidationVerdict;
	failureLines: string[];
	key?: string;
	capturedAt?: number;
	/** Set when a task is revised so the next dispatch narrows the baseline monotonically. */
	needsRecapture?: boolean;
}

const FAILURE_LINE_RE =
	/^.*(?:\bFAIL(?:ED)?\b|\bnot ok\b|[✗✘×]|\bERROR\b|\bAssertionError\b|\berror TS\d+\b).*$/gm;
const DYNAMIC_TOKEN_RE = /\d+(?:\.\d+)?\s*m?s\b|0x[0-9a-f]+/gi;
const MAX_FAILURE_TAIL_CHARS = 1800;
const MAX_PERSISTED_BASELINE_LINES = 500;

function isOutputTruncated(observation: PianolaSandboxObservation | null | undefined): boolean {
	const flag = observation?.outputTruncated;
	if (typeof flag === 'boolean') return flag;
	if (flag && typeof flag === 'object') {
		return flag.stdout === true || flag.stderr === true;
	}
	return false;
}

/**
 * Signal-terminated processes (POSIX 128+signal such as 137 SIGKILL / 139 SIGSEGV,
 * or negative return codes from Python subprocess) did not complete their test suite
 * and must never be treated as equivalent to a known baseline failure.
 */
function isAbnormalTermination(returncode: number | null): boolean {
	return returncode === null || returncode < 0 || returncode >= 128;
}

/**
 * Extract a bounded, ANSI-free tail of validation stderr/stdout so fixers and
 * operators see the actual failing test or error instead of only an exit code.
 */
export function formatValidationFailureTail(
	observation: Pick<PianolaSandboxObservation, 'stdout' | 'stderr'>,
	maxChars = MAX_FAILURE_TAIL_CHARS
): string {
	const parts = [
		stripAnsiCodes(observation.stderr).trim(),
		stripAnsiCodes(observation.stdout).trim(),
	].filter(Boolean);
	if (parts.length === 0) return '';
	const combined = parts.join('\n');
	if (combined.length <= maxChars) return combined;
	return `...${combined.slice(-maxChars)}`;
}

/**
 * Extract normalized failure lines from command output so before-vs-after
 * validation runs can detect new regressions even when a suite is already red.
 */
export function extractFailureLines(output: string): string[] {
	const clean = stripAnsiCodes(output);
	const seen = new Set<string>();
	for (const match of clean.matchAll(FAILURE_LINE_RE)) {
		const normalized = match[0].replace(DYNAMIC_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
		if (normalized) seen.add(normalized);
	}
	return [...seen].sort();
}

/** Compact a live baseline sandbox observation into a small persistable summary. */
export function summarizeValidationBaseline(
	spec: PianolaTaskValidation,
	observation: PianolaSandboxObservation,
	key?: string,
	capturedAt = Date.now()
): PianolaValidationBaseline {
	const evaluated = validatePianolaVerdict(spec, observation);
	const failureLines =
		evaluated.verdict === 'failed'
			? extractFailureLines(`${observation.stderr}\n${observation.stdout}`).slice(
					0,
					MAX_PERSISTED_BASELINE_LINES
				)
			: [];
	return {
		verdict: evaluated.verdict,
		failureLines,
		...(key ? { key } : {}),
		capturedAt,
	};
}

/** Validate a persisted baseline summary loaded from a plan task. */
export function parsePersistedValidationBaseline(raw: unknown): PianolaValidationBaseline | null {
	if (!isRecord(raw)) return null;
	if (raw.verdict !== 'verified' && raw.verdict !== 'failed' && raw.verdict !== 'unknown') {
		return null;
	}
	if (!isStringArray(raw.failureLines)) return null;
	const key = typeof raw.key === 'string' && raw.key.trim() ? raw.key : undefined;
	const capturedAt =
		typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)
			? raw.capturedAt
			: undefined;
	return {
		verdict: raw.verdict,
		failureLines: raw.failureLines.slice(0, MAX_PERSISTED_BASELINE_LINES),
		...(key ? { key } : {}),
		...(capturedAt !== undefined ? { capturedAt } : {}),
		...(raw.needsRecapture === true ? { needsRecapture: true } : {}),
	};
}

/**
 * Narrow a pre-revision baseline against a fresh capture from the revised checkout:
 * - Failures fixed by the earlier attempt are removed (so reintroducing them fails).
 * - New failures introduced by the rejected attempt are never added to the baseline.
 */
export function narrowValidationBaselineOnRecapture(
	prior: PianolaValidationBaseline,
	current: PianolaValidationBaseline
): PianolaValidationBaseline {
	const priorLines = prior.verdict === 'failed' ? new Set(prior.failureLines) : null;
	const sharedFailures =
		priorLines && current.verdict === 'failed'
			? current.failureLines.filter((line) => priorLines.has(line))
			: [];
	return {
		verdict: sharedFailures.length > 0 ? 'failed' : 'verified',
		failureLines: sharedFailures,
		...(current.key ? { key: current.key } : {}),
		...(current.capturedAt !== undefined ? { capturedAt: current.capturedAt } : {}),
	};
}

/** Failure lines present in `afterOutput` that were not present in `beforeOutput`. */
export function diffNewFailures(beforeOutput: string, afterOutput: string): string[] {
	const before = new Set(extractFailureLines(beforeOutput));
	return extractFailureLines(afterOutput).filter((line) => !before.has(line));
}

export function translatePianolaSandboxPath(path: string): string {
	const windows = /^([a-zA-Z]):[\\/](.*)$/.exec(path);
	return windows ? `/mnt/${windows[1].toLowerCase()}/${windows[2].replace(/\\/g, '/')}` : path;
}

function insideTarget(target: string, artifact: string): boolean {
	const normalizedTarget = translatePianolaSandboxPath(target).replace(/\/+$/, '');
	const normalizedArtifact = translatePianolaSandboxPath(artifact);
	const resolve = (path: string): string => {
		const parts: string[] = [];
		for (const part of path.split('/')) {
			if (!part || part === '.') continue;
			if (part === '..') parts.pop();
			else parts.push(part);
		}
		return '/' + parts.join('/');
	};
	const root = resolve(normalizedTarget);
	const candidate = resolve(
		normalizedArtifact.startsWith('/')
			? normalizedArtifact
			: `${normalizedTarget}/${normalizedArtifact}`
	);
	return candidate === root || candidate.startsWith(root + '/');
}

export function validatePianolaVerdict(
	spec: PianolaTaskValidation,
	observation: PianolaSandboxObservation
): { verdict: PianolaValidationVerdict; reason: string } {
	if (spec.artifacts?.some((artifact) => !insideTarget(spec.target, artifact)))
		return { verdict: 'failed', reason: 'Artifact path outside validation target' };
	if (observation.policyViolation)
		return { verdict: 'failed', reason: observation.policyViolation };
	if (!observation.observed)
		return { verdict: 'unknown', reason: observation.error ?? 'Sandbox could not start' };
	if (observation.timedOut) return { verdict: 'unknown', reason: 'Validation timed out' };
	if (observation.readOnlyWriteDetected === true)
		return {
			verdict: 'unknown',
			reason: 'Validation attempted a write to a read-only file system',
		};
	if (
		(observation.returncode === 126 || observation.returncode === 127) &&
		/No such file or directory|not found|Permission denied/i.test(observation.stderr)
	)
		return { verdict: 'unknown', reason: observation.stderr.trim() };
	if (observation.returncode !== 0 && /Read-only file system/i.test(observation.stderr))
		return { verdict: 'unknown', reason: observation.stderr.trim() };
	if (observation.returncode !== 0) {
		const tail = formatValidationFailureTail(observation);
		return {
			verdict: 'failed',
			reason: tail
				? `Validation command exited ${observation.returncode}: ${tail}`
				: `Validation command exited ${observation.returncode}`,
		};
	}
	return { verdict: 'verified', reason: 'Validation command passed' };
}

/**
 * Evaluate a post-edit validation observation against an optional pre-edit baseline
 * observation (and optional rerun observation to filter flaky failures).
 */
export function evaluateValidationWithBaseline(input: {
	spec: PianolaTaskValidation;
	after: PianolaSandboxObservation;
	baseline?: PianolaSandboxObservation | PianolaValidationBaseline | null;
	rerun?: PianolaSandboxObservation | null;
}): { verdict: PianolaValidationVerdict; reason: string; newFailures: string[] } {
	const baseResult = validatePianolaVerdict(input.spec, input.after);
	if (baseResult.verdict !== 'failed') {
		return { ...baseResult, newFailures: [] };
	}
	const { baseline } = input;
	let baselineFailed = false;
	let beforeLines: Set<string> | null = null;
	if (baseline) {
		if ('observed' in baseline) {
			if (validatePianolaVerdict(input.spec, baseline).verdict === 'failed') {
				baselineFailed = true;
				beforeLines = new Set(extractFailureLines(`${baseline.stderr}\n${baseline.stdout}`));
			}
		} else if (baseline.verdict === 'failed') {
			baselineFailed = true;
			beforeLines = new Set(baseline.failureLines);
		}
	}
	if (!baselineFailed || !beforeLines) {
		return {
			...baseResult,
			newFailures: extractFailureLines(`${input.after.stderr}\n${input.after.stdout}`),
		};
	}
	const afterCombined = `${input.after.stderr}\n${input.after.stdout}`;
	const afterLines = extractFailureLines(afterCombined);
	let fresh = afterLines.filter((line) => !beforeLines.has(line));

	if (input.rerun) {
		const rerunResult = validatePianolaVerdict(input.spec, input.rerun);
		if (rerunResult.verdict === 'verified') {
			return {
				verdict: 'verified',
				reason: 'Validation passed on rerun',
				newFailures: [],
			};
		}
		if (rerunResult.verdict === 'failed') {
			if (isAbnormalTermination(input.rerun.returncode)) {
				return {
					verdict: 'failed',
					reason: `Validation rerun terminated abnormally (exit ${input.rerun.returncode}); cannot confirm baseline match`,
					newFailures: fresh,
				};
			}
			if (isOutputTruncated(input.rerun)) {
				return {
					verdict: 'failed',
					reason: 'Validation rerun output was truncated; cannot confirm failures match baseline',
					newFailures: fresh,
				};
			}
			const rerunCombined = `${input.rerun.stderr}\n${input.rerun.stdout}`;
			const rerunStructuredLines = extractFailureLines(rerunCombined);
			// An opaque crash on rerun (no structured failure lines) cannot clear real failures.
			if (rerunStructuredLines.length > 0) {
				const rerunFresh = rerunStructuredLines.filter((line) => !beforeLines.has(line));
				if (rerunFresh.length === 0) {
					return {
						verdict: 'verified',
						reason: 'Transient validation failure did not reproduce on rerun; matched baseline',
						newFailures: [],
					};
				}
				// Rerun still failed with new failures outside the baseline: report the rerun's
				// new failures even when they differ from the first run.
				fresh = rerunFresh;
			}
		}
	} else if (isAbnormalTermination(input.after.returncode)) {
		return {
			verdict: 'failed',
			reason:
				`Validation terminated abnormally (exit ${input.after.returncode}); cannot confirm baseline match (${baseResult.reason})`.slice(
					0,
					2000
				),
			newFailures: fresh,
		};
	} else if (isOutputTruncated(input.after)) {
		return {
			verdict: 'failed',
			reason:
				`Validation output was truncated; cannot confirm failures match baseline (${baseResult.reason})`.slice(
					0,
					2000
				),
			newFailures: fresh,
		};
	} else if (fresh.length === 0) {
		// If the output did not expose structured failure lines at all, fail conservatively
		// rather than treating an opaque crash as matching baseline.
		if (afterLines.length === 0) {
			return { ...baseResult, newFailures: [] };
		}
		return {
			verdict: 'verified',
			reason: 'Validation matched baseline failures; no new failures introduced',
			newFailures: [],
		};
	}

	const preview = fresh.slice(0, 15).join('\n');
	return {
		verdict: 'failed',
		reason:
			fresh.length > 0
				? `New validation failures (not in baseline):\n${preview}`.slice(0, 2000)
				: baseResult.reason,
		newFailures: fresh,
	};
}

export function checkFromVerdict(
	verdict: PianolaValidationVerdict,
	reason: string,
	command: readonly string[],
	startedAt: number,
	completedAt: number
): AgentRunCheck {
	return {
		name: 'independent-validation',
		status: verdict === 'verified' ? 'passed' : verdict === 'failed' ? 'failed' : 'error',
		summary: reason,
		command: command.join(' '),
		startedAt,
		completedAt,
	};
}
