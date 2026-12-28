/**
 * ActivityLogDetail - Expanded detail view for a single Cue run execution.
 *
 * Shows metadata grid, event payload, stdout, and stderr.
 */

import {
	Clock,
	Zap,
	Terminal,
	AlertTriangle,
	Filter,
	ShieldAlert,
	PauseCircle,
	FileCheck,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { CueRunResult } from '../../hooks/useCue';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { readCueGateRecord, type CueGateRecord } from '../../../shared/cue/gate';
import {
	readCueInjectionRecord,
	type CueInjectionRecord,
} from '../../../shared/cue/injection-screen';
import { isCueRunBlocked } from '../../../shared/cue/contracts';
import {
	type activityLogColors,
	cleanStderrForDisplay,
	formatDuration,
	formatPayloadEntries,
} from './cueModalUtils';

/** What each gate outcome is called in the detail view. */
const GATE_OUTCOME_LABEL: Record<CueGateRecord['outcome'], string> = {
	passed: 'Passed',
	gated: 'Skipped the run',
	'ran-unchecked': 'Not checked, ran anyway',
};

/** What each injection screen outcome is called in the detail view. */
const INJECTION_OUTCOME_LABEL: Record<CueInjectionRecord['outcome'], string> = {
	clean: 'Clean',
	blocked: 'Blocked the run',
	held: 'Held for you: not screened',
	allowed: 'Allowed by you',
	'ran-unscreened': 'Not screened, ran anyway',
	'own-text': 'Your own text: not scored',
	cleared: 'Cleared by the second opinion',
	squelched: 'Review bot comment: a local hit alone does not stop it',
};

/** The color an injection screen outcome is drawn in. */
function injectionOutcomeColor(
	outcome: CueInjectionRecord['outcome'],
	statusColors: ActivityLogDetailProps['statusColors']
): string {
	if (outcome === 'blocked') return statusColors.error;
	if (outcome === 'ran-unscreened' || outcome === 'held') return statusColors.warning;
	return statusColors.textMain;
}

interface ActivityLogDetailProps {
	entry: CueRunResult;
	theme: Theme;
	statusColors: ReturnType<typeof activityLogColors>;
	onOpenPolicyReceipt?: (receiptId: string) => void;
}

export function ActivityLogDetail({
	entry,
	theme,
	statusColors,
	onOpenPolicyReceipt,
}: ActivityLogDetailProps) {
	const payloadEntries = formatPayloadEntries(entry.event.payload);
	const gate = readCueGateRecord(entry.event.payload);
	const injection = readCueInjectionRecord(entry.event.payload);
	const hasStdout = entry.stdout.trim().length > 0;
	// Apply the benign-stderr filter at display time too so older log entries
	// (captured before the backend filter existed) don't paint the red Errors
	// panel with agent-CLI diagnostics that aren't actually errors.
	const displayStderr = cleanStderrForDisplay(entry.stderr);
	// A blocked run's `stderr` IS the screen's reason, which the Injection
	// screen section already shows. Nothing ran, so there are no other errors.
	const hasStderr = displayStderr.trim().length > 0 && !isCueRunBlocked(entry.status);

	const isPolicyPaused = entry.status === 'paused_policy';
	const isPolicyBlocked = entry.status === 'blocked_policy';
	const receiptId =
		entry.policyReceiptId ??
		(typeof entry.event.payload?.policyReceiptId === 'string'
			? entry.event.payload.policyReceiptId
			: null);
	const policyId =
		entry.policyId ??
		(typeof entry.event.payload?.policyId === 'string' ? entry.event.payload.policyId : null);

	return (
		<div
			className="mt-1 mb-2 rounded-md px-3 py-3 text-xs space-y-3"
			style={{ backgroundColor: theme.colors.bgMain, border: `1px solid ${theme.colors.border}` }}
		>
			{(isPolicyPaused || isPolicyBlocked || receiptId || policyId) && (
				<div
					className="rounded px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 border"
					style={{
						backgroundColor: isPolicyBlocked ? statusColors.errorFill : statusColors.warningFill,
						borderColor: isPolicyBlocked ? `${theme.colors.error}60` : `${theme.colors.warning}60`,
					}}
					data-testid="activity-policy-detail"
				>
					<div className="flex flex-wrap items-center gap-2 min-w-0">
						{isPolicyBlocked ? (
							<ShieldAlert className="w-3.5 h-3.5 shrink-0" style={{ color: statusColors.error }} />
						) : isPolicyPaused ? (
							<PauseCircle
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: statusColors.warning }}
							/>
						) : (
							<FileCheck className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
						)}
						<span
							className="font-semibold"
							style={{
								color: isPolicyBlocked
									? statusColors.error
									: isPolicyPaused
										? statusColors.warning
										: theme.colors.textMain,
							}}
						>
							{isPolicyBlocked
								? 'Blocked by Policy'
								: isPolicyPaused
									? 'Paused by Guardrail'
									: 'Policy Receipt Linked'}
						</span>
						{policyId && (
							<span
								className="font-mono text-2xs px-1.5 py-0.5 rounded"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textMain,
								}}
							>
								{policyId}
							</span>
						)}
						{receiptId && (
							<span
								className="font-mono text-2xs px-1.5 py-0.5 rounded"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
								}}
								data-testid="activity-policy-receipt-id"
							>
								Receipt: {receiptId}
							</span>
						)}
					</div>
					{receiptId && onOpenPolicyReceipt && (
						<button
							type="button"
							onClick={() => onOpenPolicyReceipt(receiptId)}
							className="px-2 py-0.5 rounded text-2xs font-medium border whitespace-nowrap hover:underline cursor-pointer"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: statusColors.accent,
							}}
						>
							View in Safety Audit
						</button>
					)}
				</div>
			)}

			{/* Execution metadata */}
			<div className="grid grid-cols-2 gap-x-6 gap-y-1">
				<div className="flex items-center gap-1.5">
					<Clock className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					<span style={{ color: theme.colors.textDim }}>Started:</span>
					<span style={{ color: theme.colors.textMain }}>
						{new Date(entry.startedAt).toLocaleString()}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<Clock className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					<span style={{ color: theme.colors.textDim }}>Duration:</span>
					<span style={{ color: theme.colors.textMain }}>{formatDuration(entry.durationMs)}</span>
				</div>
				<div className="flex items-center gap-1.5">
					<Zap className="w-3 h-3" style={{ color: CUE_COLOR }} />
					<span style={{ color: theme.colors.textDim }}>Event:</span>
					<span style={{ color: theme.colors.textMain }}>{entry.event.type}</span>
				</div>
				<div className="flex items-center gap-1.5">
					<Terminal className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					<span style={{ color: theme.colors.textDim }}>Exit code:</span>
					<span
						style={{
							color:
								entry.exitCode === 0
									? statusColors.success
									: entry.exitCode != null
										? statusColors.error
										: theme.colors.textDim,
						}}
					>
						{entry.exitCode ?? '-'}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span style={{ color: theme.colors.textDim }}>Session:</span>
					<span style={{ color: theme.colors.textMain }}>{entry.sessionName}</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span style={{ color: theme.colors.textDim }}>Run ID:</span>
					<span className="font-mono" style={{ color: theme.colors.textDim }}>
						{entry.runId.slice(0, 8)}
					</span>
				</div>
			</div>

			{/* Gate verdict: why this event did or did not start a run */}
			{gate && (
				<div data-testid="cue-activity-gate">
					<div className="flex items-center gap-1 text-2xs font-bold uppercase tracking-wider mb-1">
						<Filter
							className="w-3 h-3"
							style={{
								color: gate.outcome === 'ran-unchecked' ? statusColors.warning : CUE_COLOR,
							}}
						/>
						<span style={{ color: theme.colors.textDim }}>Gate</span>
						<span
							className="normal-case tracking-normal font-normal"
							style={{
								color:
									gate.outcome === 'ran-unchecked' ? statusColors.warning : theme.colors.textMain,
							}}
						>
							{GATE_OUTCOME_LABEL[gate.outcome]}
						</span>
					</div>
					{gate.reason && (
						<div
							className="rounded px-2 py-1.5 text-xs-plus select-text"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{gate.reason}
						</div>
					)}
				</div>
			)}

			{/* Injection screen: what it found in the untrusted text of this event */}
			{injection && (
				<div data-testid="cue-activity-injection-screen">
					<div className="flex items-center gap-1 text-2xs font-bold uppercase tracking-wider mb-1">
						<ShieldAlert
							className="w-3 h-3"
							style={{
								color:
									injection.outcome === 'clean'
										? CUE_COLOR
										: injectionOutcomeColor(injection.outcome, statusColors),
							}}
						/>
						<span style={{ color: theme.colors.textDim }}>Injection screen</span>
						<span
							className="normal-case tracking-normal font-normal"
							style={{
								color: injectionOutcomeColor(injection.outcome, statusColors),
							}}
						>
							{INJECTION_OUTCOME_LABEL[injection.outcome]}
						</span>
					</div>
					{injection.reason && (
						<div
							className="rounded px-2 py-1.5 text-xs-plus select-text"
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
						>
							{injection.reason}
						</div>
					)}
				</div>
			)}

			{/* Event payload */}
			{payloadEntries.length > 0 && (
				<div>
					<div
						className="text-2xs font-bold uppercase tracking-wider mb-1"
						style={{ color: theme.colors.textDim }}
					>
						Event Payload
					</div>
					<div
						className="rounded px-2 py-1.5 font-mono text-xs-plus space-y-0.5 max-h-32 overflow-y-auto"
						style={{ backgroundColor: theme.colors.bgActivity }}
					>
						{payloadEntries.map(([key, value]) => (
							<div key={key} className="flex gap-2">
								<span className="flex-shrink-0" style={{ color: CUE_COLOR }}>
									{key}:
								</span>
								<span className="break-all" style={{ color: theme.colors.textMain }}>
									{value}
								</span>
							</div>
						))}
					</div>
				</div>
			)}

			{/* stdout */}
			{hasStdout && (
				<div>
					<div
						className="text-2xs font-bold uppercase tracking-wider mb-1"
						style={{ color: theme.colors.textDim }}
					>
						Output
					</div>
					<pre
						className="rounded px-2 py-1.5 text-xs-plus max-h-48 overflow-y-auto whitespace-pre-wrap break-all"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
					>
						{entry.stdout.slice(-5000)}
					</pre>
				</div>
			)}

			{/* stderr */}
			{hasStderr && (
				<div>
					<div className="flex items-center gap-1 text-2xs font-bold uppercase tracking-wider mb-1">
						<AlertTriangle className="w-3 h-3" style={{ color: statusColors.error }} />
						<span style={{ color: statusColors.error }}>Errors</span>
					</div>
					<pre
						className="rounded px-2 py-1.5 text-xs-plus max-h-32 overflow-y-auto whitespace-pre-wrap break-all"
						style={{ backgroundColor: statusColors.errorFill, color: statusColors.error }}
					>
						{displayStderr.slice(-3000)}
					</pre>
				</div>
			)}
		</div>
	);
}
