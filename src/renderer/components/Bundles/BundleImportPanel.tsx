/**
 * BundleImportPanel - Safe-by-default bundle importer inside Import Agent modal.
 *
 * Defaults every risky capability OFF (`refuseShellCommands: true`,
 * `useLocal: false`, `allowMcpCommands: false`, `allowExecutables: false`,
 * `startPaused: true`). Surfaces exact shell commands, `.mcp.json` launch
 * commands, executable scripts, `local.json` overrides, and Tier 0 forbidden
 * paths via `BundleConsentChecklist`, escalating opted-in Tier 2 capabilities
 * through `CuePolicyRiskModal` pinned to `bundleSha256`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	Copy,
	FileArchive,
	FolderOpen,
	Hash,
	PackagePlus,
	RefreshCw,
	ShieldAlert,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { CueBundleManifest } from '../../../shared/cue-bundle-types';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { CueBundleFailure, CueBundleInspectOutcome } from '../../../main/cue-bundle-service';
import type { CueBundleImportPlan } from '../../../main/cue/bundle/cue-bundle-importer';
import { canonicalJson } from '../../../shared/canonicalJson';
import { shellEscape } from '../../../shared/maestro-lib/launch/shell-escape';
import { cueBundleService } from '../../services/cueBundle';
import { notifyToast } from '../../stores/notificationStore';
import { captureException } from '../../utils/sentry';
import { Spinner } from '../ui/Spinner';
import { BundleNotice, ChipList } from './bundleUi';
import {
	BundleConsentChecklist,
	DEFAULT_BUNDLE_CONSENT_STATE,
	type BundleConsentState,
} from './BundleConsentChecklist';
import { CuePolicyRiskModal } from '../CueModal/policy/CuePolicyRiskModal';
import { copyCliRemediation, shortHash } from '../CueModal/policy/policyUiHelpers';

type Inspection = Extract<CueBundleInspectOutcome, { ok: true }>;

export interface BundleImportPanelProps {
	theme: Theme;
	/** Called after an import lands, with what it did. */
	onImported?: (plan: CueBundleImportPlan) => void;
	/** Left Bar group the created agents go in. */
	groupId?: string;
	/** Open the file chooser as soon as the panel mounts. */
	chooseOnMount?: boolean;
}

function asFailure(error: unknown, code: string): CueBundleFailure {
	return { ok: false, code, message: error instanceof Error ? error.message : String(error) };
}

function count(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function claudeSummary(manifest: CueBundleManifest): string[] {
	const lines: string[] = [];
	for (const ws of manifest.workspaces) {
		const c = ws.claude;
		if (!c) continue;
		const parts = [
			c.skills?.length ? count(c.skills.length, 'skill') : '',
			c.mcpServers?.length ? count(c.mcpServers.length, 'MCP server') : '',
			c.projectMemory?.length || c.autoMemory?.length
				? count((c.projectMemory?.length ?? 0) + (c.autoMemory?.length ?? 0), 'memory file')
				: '',
		].filter(Boolean);
		if (parts.length > 0) lines.push(`${ws.key}: ${parts.join(', ')}`);
	}
	return lines;
}

/**
 * Build a POSIX shell (bash/zsh/sh) CLI command for importing the bundle.
 * Uses single-quote POSIX shell escaping (`shellEscape`) so `$VAR`, `$(...)`,
 * backticks, and whitespace in `bundlePath` are passed literally.
 */
function buildBundleCliCommand(
	bundlePath: string,
	consent: BundleConsentState,
	isExactCopy: boolean
): string {
	const flags: string[] = [];
	if (!consent.refuseShellCommands) flags.push('--allow-shell');
	if (consent.allowMcpCommands) flags.push('--allow-mcp');
	if (consent.allowExecutables) flags.push('--allow-executables');
	if (isExactCopy && consent.useLocal) flags.push('--use-local');
	if (!consent.startPaused) flags.push('--start-active');
	return `maestro-cli bundle import ${shellEscape(bundlePath)}${flags.length ? ` ${flags.join(' ')}` : ''}`;
}

function buildBundleRiskViolation(
	bundlePath: string,
	plan: CueBundleImportPlan,
	consent: BundleConsentState,
	isExactCopy: boolean
): CuePolicyViolation {
	const optedShell = !consent.refuseShellCommands ? plan.shellCommands : [];
	const optedMcp = consent.allowMcpCommands ? plan.mcpServers : [];
	const optedExec = consent.allowExecutables ? plan.executables : [];
	const optedLocal = isExactCopy && consent.useLocal;

	const enabledLabels: string[] = [];
	if (optedShell.length > 0) enabledLabels.push(`${optedShell.length} shell command(s)`);
	if (optedMcp.length > 0) enabledLabels.push(`${optedMcp.length} MCP server(s)`);
	if (optedExec.length > 0) enabledLabels.push(`${optedExec.length} executable file(s)`);
	if (optedLocal) enabledLabels.push('local.json machine settings & secrets');

	return {
		policyId: 'cue.risk.bundle-unverified-import',
		tier: 2,
		outcome: 'escalate',
		code: 'CUE_POLICY_BLOCKED',
		message: `Importing "${plan.bundle.name}" with elevated capabilities enabled: ${enabledLabels.join(', ')}.`,
		overridable: true,
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		bundleHash: plan.bundleSha256,
		safeFix: {
			label: 'Import Safely Without Risky Items',
			patch: {
				refuseShellCommands: true,
				allowMcpCommands: false,
				allowExecutables: false,
				useLocal: false,
				startPaused: true,
			},
		},
		blastRadius: {
			summary: `Archive SHA-256 ${shortHash(plan.bundleSha256) ?? 'unknown'} will apply ${enabledLabels.join(', ')} to ${plan.agents.length} agent(s).`,
			affectedAgents: plan.agents.map((a) => `${a.name} (${a.toolType})`),
			affectedSubscriptions: plan.cueConfigs.flatMap((c) => [...c.added, ...c.replaced]),
			shellCommands: optedShell.map((c) => `${c.subscription}: ${c.command}`),
			mcpServers: optedMcp.map((m) =>
				m.command ? `${m.name}: ${m.command} ${(m.args ?? []).join(' ')}`.trim() : m.name
			),
			executables: optedExec.map((e) => e.source),
			pausedTriggers: consent.startPaused
				? plan.pausedSubscriptions.map((p) => p.subscription)
				: undefined,
		},
		remediation: {
			summary:
				'Review every shell command, MCP server, and executable script before confirming, or import safely with elevated capabilities disabled.',
			cliCommand: buildBundleCliCommand(bundlePath, consent, isExactCopy),
		},
	};
}

export function BundleImportPanel({
	theme,
	onImported,
	groupId,
	chooseOnMount = false,
}: BundleImportPanelProps) {
	const [inspection, setInspection] = useState<Inspection | null>(null);
	const [folders, setFolders] = useState<Record<string, string>>({});
	const [consent, setConsent] = useState<BundleConsentState>({ ...DEFAULT_BUNDLE_CONSENT_STATE });
	const [plan, setPlan] = useState<CueBundleImportPlan | null>(null);
	const [plannedInputKey, setPlannedInputKey] = useState<string | null>(null);
	const [failure, setFailure] = useState<CueBundleFailure | null>(null);
	const [force, setForce] = useState(false);
	const [busy, setBusy] = useState<'inspect' | 'plan' | 'import' | null>(null);
	const [imported, setImported] = useState<CueBundleImportPlan | null>(null);
	const [reviewingRisk, setReviewingRisk] = useState(false);

	const manifest = inspection?.manifest;
	const isExactCopy = !!manifest?.local;
	const forbiddenIssues = useMemo(() => {
		if (!inspection) return [];
		return [...inspection.errors, ...inspection.warnings].filter(
			(i) => i.code === 'FORBIDDEN_ENTRY' || i.code === 'PATH_ESCAPE'
		);
	}, [inspection]);

	/** The folders an exact copy came from that exist here, suggested only when useLocal is opted in. */
	const suggested = useMemo(() => {
		const out: Record<string, string> = {};
		if (!consent.useLocal) return out;
		for (const [key, folder] of Object.entries(inspection?.localWorkspaces ?? {})) {
			if (folder.exists) out[key] = folder.path;
		}
		return out;
	}, [inspection, consent.useLocal]);
	const effectiveFolders = useMemo(() => ({ ...suggested, ...folders }), [suggested, folders]);
	const allMapped = useMemo(
		() => !!manifest && manifest.workspaces.every((ws) => !!effectiveFolders[ws.key]),
		[manifest, effectiveFolders]
	);

	/** Safe-by-default flags threaded identically to dry-run plan and apply. */
	const requestExtras = useMemo(
		() => ({
			...(groupId ? { groupId } : {}),
			refuseShellCommands: consent.refuseShellCommands,
			allowShellCommands: !consent.refuseShellCommands,
			allowMcpCommands: consent.allowMcpCommands,
			allowExecutables: consent.allowExecutables,
			startPaused: consent.startPaused,
			...(isExactCopy ? { useLocal: consent.useLocal } : {}),
		}),
		[groupId, isExactCopy, consent]
	);

	const planInputKey = useMemo(() => {
		if (!inspection?.valid || !allMapped) return null;
		return canonicalJson({
			bundlePath: inspection.bundlePath,
			workspaces: effectiveFolders,
			...requestExtras,
		});
	}, [inspection, allMapped, effectiveFolders, requestExtras]);

	const reset = () => {
		setPlan(null);
		setPlannedInputKey(null);
		setFailure(null);
		setForce(false);
		setImported(null);
		setReviewingRisk(false);
	};

	const inspectPath = useCallback(async (bundlePath: string) => {
		reset();
		setInspection(null);
		setFolders({});
		setConsent({ ...DEFAULT_BUNDLE_CONSENT_STATE });
		setBusy('inspect');
		try {
			const outcome = await cueBundleService.inspect(bundlePath);
			if (outcome.ok) setInspection(outcome);
			else setFailure(outcome);
		} catch (error) {
			captureException(error, { extra: { context: 'BundleImportPanel.inspect' } });
			setFailure(asFailure(error, 'BUNDLE_UNREADABLE'));
		} finally {
			setBusy(null);
		}
	}, []);

	const handleChoose = useCallback(async () => {
		const bundlePath = await cueBundleService.chooseFile();
		if (!bundlePath) return;
		await inspectPath(bundlePath);
	}, [inspectPath]);

	const choseOnMount = useRef(false);
	useEffect(() => {
		if (!chooseOnMount || choseOnMount.current) return;
		choseOnMount.current = true;
		void handleChoose();
	}, [chooseOnMount, handleChoose]);

	const handlePickFolder = useCallback(async (key: string) => {
		const folder = await window.maestro.dialog.selectFolder();
		if (!folder) return;
		setFolders((prev) => ({ ...prev, [key]: folder }));
	}, []);

	// Dry run whenever the bundle and its folders are all known.
	useEffect(() => {
		if (!inspection?.valid || !allMapped || !planInputKey) {
			setPlan(null);
			setPlannedInputKey(null);
			setReviewingRisk(false);
			return;
		}
		let cancelled = false;
		setBusy('plan');
		setFailure(null);
		setImported(null);
		setReviewingRisk(false);
		// Invalidate any prior plan's authorization key until this target's dry run succeeds.
		setPlannedInputKey(null);
		// Approval to overwrite covers the conflicts the user saw, not a new plan's.
		setForce(false);
		cueBundleService
			.plan({ bundlePath: inspection.bundlePath, workspaces: effectiveFolders, ...requestExtras })
			.then((outcome) => {
				if (cancelled) return;
				if (outcome.ok) {
					setPlan(outcome.plan);
					setPlannedInputKey(planInputKey);
				} else {
					setPlan(null);
					setPlannedInputKey(null);
					setFailure(outcome);
				}
			})
			.catch((error) => {
				if (cancelled) return;
				captureException(error, { extra: { context: 'BundleImportPanel.plan' } });
				setPlan(null);
				setPlannedInputKey(null);
				setFailure(asFailure(error, 'WRITE_FAILED'));
			})
			.finally(() => {
				if (!cancelled) setBusy(null);
			});
		return () => {
			cancelled = true;
		};
	}, [inspection, allMapped, effectiveFolders, requestExtras, planInputKey]);

	const planMatchesCurrentInputs =
		!!plan && planInputKey !== null && plannedInputKey === planInputKey;

	const executeImport = useCallback(
		async (overrideConsent?: BundleConsentState) => {
			if (!inspection || !plan || !planMatchesCurrentInputs) return;
			const activeConsent = overrideConsent ?? consent;
			const extras = {
				...(groupId ? { groupId } : {}),
				refuseShellCommands: activeConsent.refuseShellCommands,
				allowShellCommands: !activeConsent.refuseShellCommands,
				allowMcpCommands: activeConsent.allowMcpCommands,
				allowExecutables: activeConsent.allowExecutables,
				startPaused: activeConsent.startPaused,
				...(isExactCopy ? { useLocal: activeConsent.useLocal } : {}),
			};
			setBusy('import');
			setFailure(null);
			try {
				const importRequest = {
					bundlePath: inspection.bundlePath,
					workspaces: effectiveFolders,
					force,
					expectedBundleSha256: plan.bundleSha256,
					...extras,
				};
				const outcome = await cueBundleService.import(importRequest);
				if (!outcome.ok) {
					setFailure(outcome);
					return;
				}
				setImported(outcome.plan);
				setPlan(null);
				setPlannedInputKey(null);
				notifyToast({
					color: 'green',
					title: 'Bundle imported',
					message: `${outcome.plan.bundle.name}: ${count(outcome.plan.agents.length, 'agent')}`,
				});
				onImported?.(outcome.plan);
			} catch (error) {
				captureException(error, { extra: { context: 'BundleImportPanel.import' } });
				setFailure(asFailure(error, 'WRITE_FAILED'));
			} finally {
				setBusy(null);
			}
		},
		[
			inspection,
			plan,
			planMatchesCurrentInputs,
			consent,
			groupId,
			isExactCopy,
			effectiveFolders,
			force,
			onImported,
		]
	);

	const riskyOptInCount = useMemo(() => {
		let countRisky = 0;
		if (!consent.refuseShellCommands && (plan?.shellCommands.length ?? 0) > 0) countRisky += 1;
		if (consent.allowMcpCommands && (plan?.mcpServers.length ?? 0) > 0) countRisky += 1;
		if (consent.allowExecutables && (plan?.executables.length ?? 0) > 0) countRisky += 1;
		if (isExactCopy && consent.useLocal) countRisky += 1;
		return countRisky;
	}, [consent, plan, isExactCopy]);

	const handleImportClick = useCallback(() => {
		if (!plan || !inspection || !planMatchesCurrentInputs) return;
		if (riskyOptInCount > 0) {
			setReviewingRisk(true);
			return;
		}
		void executeImport();
	}, [plan, inspection, planMatchesCurrentInputs, riskyOptInCount, executeImport]);

	const conflicts = planMatchesCurrentInputs ? (plan?.conflicts ?? []) : [];
	const canImport =
		planMatchesCurrentInputs &&
		!busy &&
		inspection?.valid === true &&
		(conflicts.length === 0 || force);
	const shaBadge = shortHash(plan?.bundleSha256);

	return (
		<div className="space-y-3" data-testid="bundle-import-panel">
			<div className="flex flex-wrap items-center gap-3">
				<button
					onClick={handleChoose}
					disabled={busy !== null}
					className="flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium border transition-colors disabled:opacity-50"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					{busy === 'inspect' ? <Spinner size={16} /> : <FileArchive className="w-4 h-4" />}
					Choose Bundle…
				</button>
				{inspection && (
					<span
						className="text-xs font-mono truncate select-text"
						style={{ color: theme.colors.textDim }}
						title={inspection.bundlePath}
					>
						{inspection.bundlePath}
					</span>
				)}
				{shaBadge && (
					<span
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-2xs"
						style={{
							backgroundColor: theme.colors.bgActivity,
							color: theme.colors.textDim,
						}}
						title={`Archive SHA-256: ${plan?.bundleSha256}`}
						data-testid="bundle-sha256-badge"
					>
						<Hash className="w-2.5 h-2.5" aria-hidden="true" />
						SHA-256: {shaBadge}
					</span>
				)}
			</div>

			{!inspection && !busy && !failure && (
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					Choose a .zip bundle to inspect its workspaces, triggers, and permissions before
					importing.
				</div>
			)}

			{manifest && (
				<div className="space-y-2 text-sm select-text" style={{ color: theme.colors.textMain }}>
					<div>
						<span className="font-medium">{manifest.name}</span>{' '}
						<span style={{ color: theme.colors.textDim }}>
							{manifest.kind === 'maestro-pipeline' ? 'pipeline' : 'agent'} from Maestro{' '}
							{manifest.producer.version}
						</span>
					</div>
					<ChipList
						theme={theme}
						label="Agents"
						items={manifest.agents.map((a) => `${a.name} (${a.toolType})`)}
					/>
					{claudeSummary(manifest).length > 0 && (
						<ChipList theme={theme} label="Claude Code assets" items={claudeSummary(manifest)} />
					)}
					{manifest.requirements.tools.length > 0 && (
						<ChipList theme={theme} label="Tools it needs" items={manifest.requirements.tools} />
					)}
				</div>
			)}

			{inspection && !inspection.valid && (
				<BundleNotice theme={theme} tone="error" title="This bundle cannot be imported">
					<ul className="list-disc pl-4 text-xs">
						{inspection.errors.map((issue) => (
							<li key={`${issue.code}:${issue.file ?? ''}:${issue.message}`}>{issue.message}</li>
						))}
					</ul>
				</BundleNotice>
			)}

			{/* Workspaces mapping */}
			{manifest && inspection?.valid && (
				<div className="space-y-2">
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Folder for each workspace (usually a clone of the project)
					</div>
					{manifest.workspaces.map((ws) => (
						<div key={ws.key} className="flex items-center gap-3 text-sm">
							<span className="w-32 shrink-0 font-mono" style={{ color: theme.colors.textMain }}>
								{ws.key}
							</span>
							<button
								onClick={() => handlePickFolder(ws.key)}
								disabled={busy === 'import'}
								aria-label={`Choose the folder for workspace ${ws.key}`}
								className="flex items-center gap-1.5 px-2 py-1 rounded border text-xs disabled:opacity-50"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							>
								<FolderOpen className="w-3.5 h-3.5" />
								{effectiveFolders[ws.key] ? 'Change…' : 'Choose…'}
							</button>
							<span
								className="text-xs font-mono truncate select-text"
								style={{
									color: effectiveFolders[ws.key] ? theme.colors.textMain : theme.colors.textDim,
								}}
							>
								{effectiveFolders[ws.key] ??
									(ws.source?.gitRemote ? `clone ${ws.source.gitRemote}` : 'not chosen')}
							</span>
						</div>
					))}
				</div>
			)}

			{/* Safe-by-default granular capability consent checklist */}
			{inspection?.valid && (isExactCopy || plan || forbiddenIssues.length > 0) && (
				<BundleConsentChecklist
					theme={theme}
					plan={plan}
					isExactCopy={isExactCopy}
					forbiddenIssues={forbiddenIssues}
					consent={consent}
					onChange={setConsent}
					disabled={busy === 'import'}
				/>
			)}

			{busy === 'plan' && (
				<div className="flex items-center gap-2 text-xs" style={{ color: theme.colors.textDim }}>
					<Spinner size={14} />
					Checking what the import would do…
				</div>
			)}

			{plan && <PlanSummary theme={theme} plan={plan} startPaused={consent.startPaused} />}

			{conflicts.length > 0 && (
				<BundleNotice theme={theme} tone="warning" title={count(conflicts.length, 'conflict')}>
					<ul className="list-disc pl-4 text-xs">
						{conflicts.map((c) => (
							<li key={`${c.kind}:${c.target}`}>{c.message}</li>
						))}
					</ul>
					<label className="flex items-center gap-2 text-xs cursor-pointer">
						<input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
						Overwrite them with the bundle&apos;s version
					</label>
				</BundleNotice>
			)}

			{failure && (
				<BundleNotice theme={theme} tone="error" title="Import refused">
					<div className="space-y-2">
						<div>{failure.message}</div>
						{failure.code === 'BUNDLE_CHANGED' && inspection?.bundlePath && (
							<button
								type="button"
								onClick={() => void inspectPath(inspection.bundlePath)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<RefreshCw className="w-3 h-3" />
								Re-Inspect Archive
							</button>
						)}
					</div>
				</BundleNotice>
			)}

			{imported && (
				<BundleNotice theme={theme} tone="success" title={`Imported ${imported.bundle.name}`}>
					{count(imported.agents.length, 'agent')} added or updated.
					{imported.cueConfigs.some((c) => c.added.length > 0 || c.replaced.length > 0)
						? consent.startPaused
							? ' Their Cue subscriptions were imported paused so you can inspect them before enabling.'
							: ' Their Cue subscriptions are active now.'
						: ''}
				</BundleNotice>
			)}

			{plan && inspection && (
				<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
					<button
						type="button"
						onClick={() =>
							void copyCliRemediation(
								buildBundleCliCommand(inspection.bundlePath, consent, isExactCopy)
							)
						}
						className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						title="Copy POSIX shell (bash/zsh) CLI command"
						data-testid="bundle-copy-cli-btn"
					>
						<Copy className="w-3.5 h-3.5" />
						Copy CLI
					</button>

					<button
						type="button"
						onClick={handleImportClick}
						disabled={!canImport}
						className="flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition-colors disabled:opacity-50 cursor-pointer"
						style={
							riskyOptInCount > 0
								? {
										backgroundColor: `${theme.colors.warning}20`,
										border: `1px solid ${theme.colors.warning}`,
										color: theme.colors.warning,
									}
								: {
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground ?? theme.colors.bgMain,
									}
						}
						data-testid="bundle-import-submit-btn"
					>
						{busy === 'import' ? (
							<Spinner size={16} />
						) : riskyOptInCount > 0 ? (
							<ShieldAlert className="w-4 h-4" />
						) : (
							<PackagePlus className="w-4 h-4" />
						)}
						{busy === 'import'
							? 'Importing…'
							: riskyOptInCount > 0
								? `Review & Import (${riskyOptInCount} Risky ${riskyOptInCount === 1 ? 'Opt-In' : 'Opt-Ins'})...`
								: 'Import Safely (Paused, No Shell)'}
					</button>
				</div>
			)}

			{reviewingRisk && plan && inspection && planMatchesCurrentInputs && (
				<CuePolicyRiskModal
					theme={theme}
					violations={[buildBundleRiskViolation(inspection.bundlePath, plan, consent, isExactCopy)]}
					targetLabel={plan.bundle.name}
					onApplySaferAlternative={() => {
						setConsent({ ...DEFAULT_BUNDLE_CONSENT_STATE });
						setReviewingRisk(false);
					}}
					onConfirm={async () => {
						setReviewingRisk(false);
						await executeImport();
					}}
					onClose={() => setReviewingRisk(false)}
				/>
			)}
		</div>
	);
}

function PlanSummary({
	theme,
	plan,
	startPaused,
}: {
	theme: Theme;
	plan: CueBundleImportPlan;
	startPaused: boolean;
}) {
	const byAction = (action: 'create' | 'overwrite' | 'unchanged') =>
		plan.files.filter((f) => f.action === action).length;
	const unsetSecrets = plan.secrets.filter((s) => !s.set);
	const added = plan.cueConfigs.flatMap((c) => c.added);
	const replaced = plan.cueConfigs.flatMap((c) => c.replaced);
	const binaries = plan.local?.applied
		? plan.local.agents.flatMap((a) => a.binaries.map((b) => `${a.agentName}: ${b}`))
		: [];

	return (
		<div className="space-y-2 text-sm select-text" style={{ color: theme.colors.textMain }}>
			<ul className="text-xs space-y-0.5">
				{plan.agents.map((a) => (
					<li key={a.id}>
						<span className="font-medium">{a.action === 'create' ? 'Add' : 'Update'}</span> {a.name}{' '}
						({a.toolType}) in <span className="font-mono">{a.cwd}</span>
					</li>
				))}
				<li>
					Files: {byAction('create')} new, {byAction('overwrite')} changed, {byAction('unchanged')}{' '}
					unchanged
				</li>
				{(added.length > 0 || replaced.length > 0) && (
					<li>
						Subscriptions: {added.length} added
						{replaced.length > 0 ? `, ${replaced.length} replaced` : ''}
						{startPaused ? ' (paused)' : ' (active)'}
					</li>
				)}
				{plan.pipeline && <li>Pipeline layout: {plan.pipeline.name}</li>}
			</ul>

			{binaries.length > 0 && (
				<BundleNotice theme={theme} tone="warning" title="Runs these binaries">
					<ul className="text-xs font-mono space-y-0.5">
						{binaries.map((b) => (
							<li key={b} className="break-all">
								{b}
							</li>
						))}
					</ul>
				</BundleNotice>
			)}

			{unsetSecrets.length > 0 && (
				<BundleNotice theme={theme} tone="info" title="Set these before the agents run">
					<ChipList
						theme={theme}
						label="Environment variables not set here"
						items={unsetSecrets.map((s) => s.name)}
					/>
				</BundleNotice>
			)}

			{plan.warnings.length > 0 && (
				<ul className="text-xs list-disc pl-4" style={{ color: theme.colors.warning }}>
					{plan.warnings.map((w) => (
						<li key={w}>{w}</li>
					))}
				</ul>
			)}
		</div>
	);
}
