/**
 * YamlPolicyPanel - Line-linked policy diagnostics, 1-click safe fixes, and
 * inline Tier 1 flex triggers for CueYamlEditor.
 *
 * Replaces the flat binary validation view with a 3-bucket summary bar:
 * - Tier 0 Hard Floors (blocks save, inline safe-fix)
 * - Tier 2/3 Risks & Criticals (consolidated consent modal on save)
 * - Tier 1 Guardrails (inline 1-click flex, zero modal fatigue)
 */

import { memo, useMemo } from 'react';
import {
	AlertOctagon,
	CornerDownRight,
	RefreshCw,
	ShieldAlert,
	ShieldOff,
	SlidersHorizontal,
	Wrench,
} from 'lucide-react';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../types';

const RAW_SHELL_TEMPLATE_REGEX = /\{\{\s*(CUE_[A-Z0-9_]+)\s*\}\}/g;

interface SubscriptionBlockRange {
	start: number;
	end: number;
	name?: string;
}

const SUB_NAME_LINE_REGEX =
	/^\s*(?:-\s+)?name\s*:\s*(?:"([^"]*)"|'([^']*)'|([^#\s][^#]*?))\s*(?:#.*)?$/;

function findSubscriptionBlockRanges(lines: readonly string[]): SubscriptionBlockRange[] {
	let subsHeaderIdx = -1;
	let subsIndent = 0;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^(\s*)subscriptions\s*:/);
		if (m) {
			subsHeaderIdx = i;
			subsIndent = m[1].length;
			break;
		}
	}
	if (subsHeaderIdx === -1) return [];

	let sectionEnd = lines.length - 1;
	let itemIndent: number | null = null;
	const itemStarts: number[] = [];

	for (let i = subsHeaderIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

		const leadingSpaces = line.match(/^(\s*)/)?.[1].length ?? 0;
		if (leadingSpaces <= subsIndent && !trimmed.startsWith('-')) {
			sectionEnd = i - 1;
			break;
		}
		const dashMatch = line.match(/^(\s*)-(?:\s|$)/);
		if (dashMatch) {
			const dashIndent = dashMatch[1].length;
			if (itemIndent === null) {
				itemIndent = dashIndent;
			}
			if (dashIndent === itemIndent) {
				itemStarts.push(i);
			}
		}
	}

	return itemStarts.map((start, idx) => {
		const end = idx + 1 < itemStarts.length ? itemStarts[idx + 1] - 1 : sectionEnd;
		let name: string | undefined;
		for (let i = start; i <= end; i++) {
			const nameMatch = lines[i].match(SUB_NAME_LINE_REGEX);
			if (nameMatch) {
				name = (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? '').trim();
				break;
			}
		}
		return { start, end, name };
	});
}

function resolveFallbackScanRange(
	lines: readonly string[],
	violation: CuePolicyViolation,
	targetIdx: number
): [number, number] | null {
	const blocks = findSubscriptionBlockRanges(lines);
	const targetSubName = violation.blastRadius?.affectedSubscriptions?.[0];

	if (targetSubName) {
		if (targetIdx >= 0) {
			const containing = blocks.find((b) => targetIdx >= b.start && targetIdx <= b.end);
			if (containing && (!containing.name || containing.name === targetSubName)) {
				return [containing.start, containing.end];
			}
		}
		const matched = blocks.find((b) => b.name === targetSubName);
		if (matched) {
			return [matched.start, matched.end];
		}
		// Never fall back to a document-wide scan when subscriptions exist and the
		// flagged subscription's block could not be located.
		return blocks.length > 0 ? null : [0, lines.length - 1];
	}

	if (targetIdx >= 0) {
		const containing = blocks.find((b) => targetIdx >= b.start && targetIdx <= b.end);
		if (containing) {
			return [containing.start, containing.end];
		}
	}

	return [0, lines.length - 1];
}

/**
 * Apply a violation's `safeFix.patch` directly to raw `cue.yaml` text,
 * targeting `violation.line` (1-based) when available so comments and
 * surrounding formatting stay intact. Fallback scans are strictly bounded to
 * the flagged subscription's YAML block so a fix can never mutate another
 * subscription.
 */
export function applyYamlSafeFix(yamlText: string, violation: CuePolicyViolation): string {
	const patch = violation.safeFix?.patch;
	if (!patch) return yamlText;

	const lines = yamlText.split('\n');
	const targetIdx =
		typeof violation.line === 'number' && violation.line >= 1 && violation.line <= lines.length
			? violation.line - 1
			: -1;
	const scanRange = resolveFallbackScanRange(lines, violation, targetIdx);

	// 1. Shell arg safety: rewrite {{CUE_VAR}} -> "$CUE_VAR"
	if (
		violation.policyId === 'cue.floor.shell-arg-safety' ||
		'shell_arg_mode' in patch ||
		typeof patch.shell === 'string'
	) {
		if (targetIdx >= 0 && RAW_SHELL_TEMPLATE_REGEX.test(lines[targetIdx])) {
			RAW_SHELL_TEMPLATE_REGEX.lastIndex = 0;
			lines[targetIdx] = lines[targetIdx].replace(
				RAW_SHELL_TEMPLATE_REGEX,
				(_m, varName: string) => `"$${varName}"`
			);
			return lines.join('\n');
		}
		RAW_SHELL_TEMPLATE_REGEX.lastIndex = 0;
		if (scanRange) {
			let replacedInBlock = false;
			for (let i = scanRange[0]; i <= scanRange[1]; i++) {
				if (RAW_SHELL_TEMPLATE_REGEX.test(lines[i])) {
					RAW_SHELL_TEMPLATE_REGEX.lastIndex = 0;
					lines[i] = lines[i].replace(
						RAW_SHELL_TEMPLATE_REGEX,
						(_m, varName: string) => `"$${varName}"`
					);
					replacedInBlock = true;
				}
				RAW_SHELL_TEMPLATE_REGEX.lastIndex = 0;
			}
			if (replacedInBlock) return lines.join('\n');
		}
		if (typeof patch.shell === 'string' && targetIdx >= 0) {
			const match = lines[targetIdx].match(/^(\s*(?:-\s+)?(?:shell|command)\s*:\s*).*$/);
			if (match) {
				lines[targetIdx] = `${match[1]}${JSON.stringify(patch.shell)}`;
				return lines.join('\n');
			}
		}
	}

	// 2. Webhook secret -> secret_env rename
	if (typeof patch.secret_env === 'string' || typeof patch.webhook_secret_env === 'string') {
		const envName = String(patch.secret_env ?? patch.webhook_secret_env);
		const replaceSecretLine = (line: string) => {
			const m = line.match(/^(\s*(?:-\s+)?)secret\s*:.*$/);
			if (m) return `${m[1]}secret_env: ${envName}`;
			return line;
		};
		if (targetIdx >= 0) {
			const updated = replaceSecretLine(lines[targetIdx]);
			if (updated !== lines[targetIdx]) {
				lines[targetIdx] = updated;
				return lines.join('\n');
			}
		}
		if (scanRange) {
			for (let i = scanRange[0]; i <= scanRange[1]; i++) {
				const updated = replaceSecretLine(lines[i]);
				if (updated !== lines[i]) {
					lines[i] = updated;
					return lines.join('\n');
				}
			}
		}
	}

	// 3. Scalar field patch (max_notifications, interval_minutes, poll_minutes, permission_mode, etc.)
	let modified = false;
	for (const [key, rawValue] of Object.entries(patch)) {
		if (rawValue === undefined) continue;
		const formattedValue =
			typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
				? String(rawValue)
				: JSON.stringify(rawValue);
		const keyRegex = new RegExp(
			`^(\\s*(?:-\\s+)?${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*).*$`
		);

		if (targetIdx >= 0 && keyRegex.test(lines[targetIdx])) {
			lines[targetIdx] = lines[targetIdx].replace(keyRegex, `$1${formattedValue}`);
			modified = true;
			continue;
		}
		if (scanRange) {
			for (let i = scanRange[0]; i <= scanRange[1]; i++) {
				if (keyRegex.test(lines[i])) {
					lines[i] = lines[i].replace(keyRegex, `$1${formattedValue}`);
					modified = true;
					break;
				}
			}
		}
	}

	return modified ? lines.join('\n') : yamlText;
}

export interface YamlPolicyPanelProps {
	theme: Theme;
	violations: CuePolicyViolation[];
	checking?: boolean;
	error?: string | null;
	onRetry?: () => void;
	onJumpToLine?: (line: number) => void;
	onApplySafeFix?: (violation: CuePolicyViolation) => void;
	onFlexTier1?: (violation: CuePolicyViolation) => void;
	onReviewViolation?: (violation: CuePolicyViolation) => void;
}

function YamlPolicyPanelInner({
	theme,
	violations,
	checking = false,
	error = null,
	onRetry,
	onJumpToLine,
	onApplySafeFix,
	onFlexTier1,
	onReviewViolation,
}: YamlPolicyPanelProps) {
	const counts = useMemo(() => {
		let floors = 0;
		let elevated = 0;
		let guardrails = 0;
		for (const v of violations) {
			if (v.tier === 0) floors += 1;
			else if (v.tier >= 2) elevated += 1;
			else guardrails += 1;
		}
		return { floors, elevated, guardrails };
	}, [violations]);

	if (error) {
		return (
			<div
				role="alert"
				className="rounded border px-3 py-2 text-xs flex items-center justify-between gap-2 shrink-0"
				style={{
					backgroundColor: `${theme.colors.error}15`,
					borderColor: `${theme.colors.error}60`,
					color: theme.colors.error,
				}}
				data-testid="yaml-policy-error"
			>
				<span className="truncate">Could not verify safety rules: {error}</span>
				{onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium shrink-0 cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
					>
						<RefreshCw className="w-3 h-3" />
						Retry
					</button>
				)}
			</div>
		);
	}

	if (violations.length === 0) {
		if (!checking) return null;
		return (
			<div
				className="rounded border px-3 py-1.5 text-2xs shrink-0"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				data-testid="yaml-policy-checking"
			>
				Checking safety policies...
			</div>
		);
	}

	const barColor =
		counts.floors > 0 || violations.some((v) => v.tier === 3)
			? theme.colors.error
			: theme.colors.warning;

	return (
		<div
			className="rounded border shrink-0 overflow-hidden text-xs"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: `${barColor}60`,
			}}
			data-testid="yaml-policy-panel"
		>
			{/* 3-bucket summary header */}
			<div
				className="px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 border-b"
				style={{
					backgroundColor: `${barColor}12`,
					borderColor: `${barColor}40`,
				}}
			>
				<div className="flex flex-wrap items-center gap-3 tabular-nums">
					<span
						className="inline-flex items-center gap-1 font-semibold"
						style={{ color: counts.floors > 0 ? theme.colors.error : theme.colors.textDim }}
					>
						<ShieldOff className="w-3 h-3" aria-hidden="true" />
						{counts.floors} Hard {counts.floors === 1 ? 'Floor' : 'Floors'}
						{counts.floors > 0 ? ' (blocks save)' : ''}
					</span>
					<span
						className="inline-flex items-center gap-1 font-semibold"
						style={{ color: counts.elevated > 0 ? theme.colors.warning : theme.colors.textDim }}
					>
						<ShieldAlert className="w-3 h-3" aria-hidden="true" />
						{counts.elevated} {counts.elevated === 1 ? 'Risk' : 'Risks'}
						{counts.elevated > 0 ? ' (consent on save)' : ''}
					</span>
					<span
						className="inline-flex items-center gap-1"
						style={{
							color: counts.guardrails > 0 ? theme.colors.warning : theme.colors.textDim,
						}}
					>
						<SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
						{counts.guardrails} {counts.guardrails === 1 ? 'Guardrail' : 'Guardrails'}
					</span>
				</div>
				{checking && (
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Checking...
					</span>
				)}
			</div>

			{/* Line-linked diagnostic list */}
			<div
				className="divide-y max-h-44 overflow-y-auto"
				style={{ borderColor: theme.colors.border }}
			>
				{violations.map((v, idx) => {
					const color = v.tier === 0 || v.tier === 3 ? theme.colors.error : theme.colors.warning;
					const tierLabel =
						v.tier === 0
							? 'HARD FLOOR'
							: v.tier === 3
								? 'CRITICAL'
								: v.tier === 2
									? 'HIGH RISK'
									: 'GUARDRAIL';
					const TierIcon =
						v.tier === 0
							? ShieldOff
							: v.tier === 3
								? AlertOctagon
								: v.tier === 2
									? ShieldAlert
									: SlidersHorizontal;

					return (
						<div
							key={`${v.policyId}:${v.line ?? idx}:${v.message}`}
							className="px-3 py-2 flex flex-wrap items-start justify-between gap-2"
							style={{ borderColor: theme.colors.border }}
							data-testid={`yaml-policy-row-${v.policyId}`}
						>
							<div className="min-w-0 flex-1 space-y-0.5">
								<div className="flex flex-wrap items-center gap-1.5">
									<TierIcon className="w-3 h-3 shrink-0" style={{ color }} aria-hidden="true" />
									{v.line != null && (
										<span
											className="font-mono text-2xs font-semibold tabular-nums"
											style={{ color: theme.colors.textMain }}
										>
											Line {v.line}
										</span>
									)}
									<span
										className="px-1.5 py-0.5 rounded text-2xs font-bold"
										style={{ backgroundColor: `${color}18`, color }}
									>
										{tierLabel}
									</span>
									<span className="font-mono text-2xs" style={{ color: theme.colors.textDim }}>
										{v.policyId}
									</span>
								</div>
								<div style={{ color: theme.colors.textMain }}>{v.message}</div>
								{v.remediation.summary && (
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										{v.remediation.summary}
									</div>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-1.5 shrink-0">
								{v.line != null && onJumpToLine && (
									<button
										type="button"
										onClick={() => onJumpToLine(v.line!)}
										className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid={`yaml-policy-jump-${v.line}`}
									>
										<CornerDownRight className="w-3 h-3" />
										Jump
									</button>
								)}
								{v.safeFix && onApplySafeFix && (
									<button
										type="button"
										onClick={() => onApplySafeFix(v)}
										className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: `${theme.colors.success}15`,
											borderColor: `${theme.colors.success}50`,
											color: theme.colors.success,
										}}
										data-testid={`yaml-policy-fix-${v.policyId}`}
									>
										<Wrench className="w-3 h-3" />
										{v.safeFix.label}
									</button>
								)}
								{v.tier === 1 && v.overridable && !v.enterpriseLocked && onFlexTier1 && (
									<button
										type="button"
										onClick={() => onFlexTier1(v)}
										className="px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: `${theme.colors.warning}60`,
											color: theme.colors.warning,
										}}
										data-testid={`yaml-policy-flex-${v.policyId}`}
									>
										Flex
									</button>
								)}
								{v.tier >= 2 && onReviewViolation && (
									<button
										type="button"
										onClick={() => onReviewViolation(v)}
										className="px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: `${color}60`,
											color,
										}}
										data-testid={`yaml-policy-review-${v.policyId}`}
									>
										Review...
									</button>
								)}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export const YamlPolicyPanel = memo(YamlPolicyPanelInner);
