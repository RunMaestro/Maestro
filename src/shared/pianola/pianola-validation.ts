import type { AgentRunCheck } from '../agent-run/types';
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
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const FAILURE_LINE_RE =
	/^.*(?:\bFAIL(?:ED)?\b|\bnot ok\b|[✗✘×]|\bERROR\b|\bAssertionError\b|\berror TS\d+\b).*$/gm;
const DYNAMIC_TOKEN_RE = /\d+(?:\.\d+)?\s*m?s\b|0x[0-9a-f]+/gi;
const MAX_FAILURE_TAIL_CHARS = 1800;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Extract a bounded, ANSI-free tail of validation stderr/stdout so fixers and
 * operators see the actual failing test or error instead of only an exit code.
 */
export function formatValidationFailureTail(
	observation: Pick<PianolaSandboxObservation, 'stdout' | 'stderr'>,
	maxChars = MAX_FAILURE_TAIL_CHARS
): string {
	const parts = [stripAnsi(observation.stderr).trim(), stripAnsi(observation.stdout).trim()].filter(
		Boolean
	);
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
	const clean = stripAnsi(output);
	const seen = new Set<string>();
	for (const match of clean.matchAll(FAILURE_LINE_RE)) {
		const normalized = match[0].replace(DYNAMIC_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
		if (normalized) seen.add(normalized);
	}
	return [...seen].sort();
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
	baseline?: PianolaSandboxObservation | null;
	rerun?: PianolaSandboxObservation | null;
}): { verdict: PianolaValidationVerdict; reason: string; newFailures: string[] } {
	const baseResult = validatePianolaVerdict(input.spec, input.after);
	if (baseResult.verdict !== 'failed') {
		return { ...baseResult, newFailures: [] };
	}
	const { baseline } = input;
	if (!baseline || validatePianolaVerdict(input.spec, baseline).verdict !== 'failed') {
		return {
			...baseResult,
			newFailures: extractFailureLines(`${input.after.stderr}\n${input.after.stdout}`),
		};
	}
	const beforeCombined = `${baseline.stderr}\n${baseline.stdout}`;
	const afterCombined = `${input.after.stderr}\n${input.after.stdout}`;
	let fresh = diffNewFailures(beforeCombined, afterCombined);
	if (fresh.length === 0) {
		// If the output did not expose structured failure lines at all, fail conservatively
		// rather than treating an opaque crash as matching baseline.
		const afterLines = extractFailureLines(afterCombined);
		if (afterLines.length === 0) {
			return { ...baseResult, newFailures: [] };
		}
		return {
			verdict: 'verified',
			reason: 'Validation matched baseline failures; no new failures introduced',
			newFailures: [],
		};
	}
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
			const rerunCombined = `${input.rerun.stderr}\n${input.rerun.stdout}`;
			const rerunStructuredLines = extractFailureLines(rerunCombined);
			// An opaque crash on rerun (no structured failure lines) cannot clear real failures.
			if (rerunStructuredLines.length > 0) {
				const rerunFresh = new Set(diffNewFailures(beforeCombined, rerunCombined));
				fresh = fresh.filter((line) => rerunFresh.has(line));
				if (fresh.length === 0) {
					return {
						verdict: 'verified',
						reason: 'Transient validation failure did not reproduce on rerun; matched baseline',
						newFailures: [],
					};
				}
			}
		}
	}
	const preview = fresh.slice(0, 15).join('\n');
	return {
		verdict: 'failed',
		reason: `New validation failures (not in baseline):\n${preview}`.slice(0, 2000),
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
