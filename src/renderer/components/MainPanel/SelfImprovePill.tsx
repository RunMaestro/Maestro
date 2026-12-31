/**
 * SelfImprovePill - compact header status pill & interactive inspector popover
 * for Maestro's built-in Recursive Self-Improvement Loop (Auto-Optimize).
 *
 * Shows live loop activity (Verifying / Refining / Evaluating / Distilling),
 * playbook version, and rolling score. Clicking opens an inspector popover to
 * view/add/pin/delete learned rules, inspect recent run scores, switch modes,
 * pause for the current workspace, trigger distillation, or roll back versions.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
	Sparkles,
	Pause,
	Play,
	Pin,
	Trash2,
	RotateCcw,
	Plus,
	CheckCircle2,
	XCircle,
	AlertTriangle,
	RefreshCw,
} from 'lucide-react';
import type { Theme } from '../../types';
import { useSettingsStore } from '../../stores/settingsStore';
import { Spinner } from '../ui/Spinner';
import type {
	PlaybookRuleCategory,
	PlaybookRuleScope,
	SelfImproveMode,
	SelfImproveState,
} from '../../../shared/selfImprove';

interface SelfImprovePillProps {
	sessionId?: string;
	tabId?: string;
	cwd: string;
	agentType: string;
	theme: Theme;
	isRemote?: boolean;
}

type InspectorTab = 'rules' | 'runs' | 'versions';

const MODE_OPTIONS: Array<{ value: SelfImproveMode; label: string }> = [
	{ value: 'polish-until-great', label: 'Polish' },
	{ value: 'verify-and-learn', label: 'Verify' },
	{ value: 'learn', label: 'Learn' },
	{ value: 'off', label: 'Off' },
];

const STATUS_LABELS: Record<SelfImproveState['activeStatus'], string> = {
	idle: 'Loop',
	verifying: 'Verifying',
	refining: 'Refining',
	evaluating: 'Scoring',
	distilling: 'Learning',
};

function scoreBadgeColor(score: number, theme: Theme): string {
	if (score >= 85) return theme.colors.success ?? '#22c55e';
	if (score >= 65) return theme.colors.warning ?? '#f59e0b';
	return theme.colors.error ?? '#ef4444';
}

export const SelfImprovePill = React.memo(function SelfImprovePill({
	sessionId,
	tabId,
	cwd,
	agentType,
	theme,
	isRemote,
}: SelfImprovePillProps) {
	const selfImproveMode = useSettingsStore((s) => s.selfImproveMode);
	const setSelfImproveMode = useSettingsStore((s) => s.setSelfImproveMode);
	const selfImproveMaxRefinements = useSettingsStore((s) => s.selfImproveMaxRefinements);
	const setSelfImproveMaxRefinements = useSettingsStore((s) => s.setSelfImproveMaxRefinements);
	const [open, setOpen] = useState(false);
	const [tab, setTab] = useState<InspectorTab>('rules');
	const [state, setState] = useState<SelfImproveState | null>(null);
	const [newRuleText, setNewRuleText] = useState('');
	const [newRuleScope, setNewRuleScope] = useState<PlaybookRuleScope>('workspace');
	const [newRuleCategory, setNewRuleCategory] = useState<PlaybookRuleCategory>('workflow');
	const [distillingManual, setDistillingManual] = useState(false);
	const [polishingManual, setPolishingManual] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const refreshReqIdRef = useRef(0);

	const api = typeof window !== 'undefined' ? window.maestro?.selfImprove : undefined;

	const refresh = useCallback(async () => {
		if (!api || !cwd || isRemote) return;
		const reqId = ++refreshReqIdRef.current;
		try {
			const next = await api.getState(cwd);
			if (reqId === refreshReqIdRef.current) {
				setState(next);
			}
		} catch {
			// Ignore unavailable IPC in test/web-preview environments.
		}
	}, [api, cwd, isRemote]);

	useEffect(() => {
		setState(null);
		setOpen(false);
		setNewRuleText('');
		void refresh();
	}, [cwd, refresh]);

	useEffect(() => {
		void refresh();
	}, [refresh, selfImproveMode]);

	useEffect(() => {
		if (!api || !cwd || isRemote) return;
		const normalizedCwd = cwd.replace(/[/\\]+$/, '');
		const unsubscribe = api.onChanged((next) => {
			if (!next.cwd || next.cwd.replace(/[/\\]+$/, '') === normalizedCwd) {
				setState(next);
			}
		});
		return unsubscribe;
	}, [api, cwd, isRemote]);

	// Close popover on outside click or Escape key.
	useEffect(() => {
		if (!open) return;
		const handlePointerDown = (event: MouseEvent) => {
			if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setOpen(false);
		};
		document.addEventListener('mousedown', handlePointerDown);
		document.addEventListener('keydown', handleKeyDown);
		return () => {
			document.removeEventListener('mousedown', handlePointerDown);
			document.removeEventListener('keydown', handleKeyDown);
		};
	}, [open]);

	if (isRemote || !cwd || !api) {
		return null;
	}

	const isOff = selfImproveMode === 'off';
	const isPolishMode = selfImproveMode === 'polish-until-great';
	const isPaused = Boolean(state?.paused);
	const activeStatus = state?.activeStatus ?? 'idle';
	const isBusy = activeStatus !== 'idle' || distillingManual || polishingManual;
	const version = state?.version ?? 1;
	const rollingScore = state?.rollingScore ?? null;
	const rules = state?.rules ?? [];
	const evaluations = state?.recentEvaluations ?? [];
	const snapshots = state?.snapshots ?? [];

	const handleTogglePause = async () => {
		try {
			const next = await api.setPaused(cwd, !isPaused);
			setState(next);
		} catch {
			// Best-effort IPC mutation.
		}
	};

	const handleAddRule = async (event: React.FormEvent) => {
		event.preventDefault();
		const trimmed = newRuleText.trim();
		if (!trimmed) return;
		try {
			const next = await api.addRule({
				cwd,
				text: trimmed,
				scope: newRuleScope,
				category: newRuleCategory,
				pinned: true,
			});
			setState(next);
			setNewRuleText('');
		} catch {
			// Best-effort IPC mutation.
		}
	};

	const handleDeleteRule = async (ruleId: string) => {
		try {
			const next = await api.deleteRule(cwd, ruleId);
			setState(next);
		} catch {
			// Best-effort IPC mutation.
		}
	};

	const handleTogglePin = async (ruleId: string) => {
		try {
			const next = await api.togglePinRule(cwd, ruleId);
			setState(next);
		} catch {
			// Best-effort IPC mutation.
		}
	};

	const handleRollback = async (targetVersion: number) => {
		try {
			const next = await api.rollback(cwd, targetVersion);
			setState(next);
		} catch {
			// Best-effort IPC mutation.
		}
	};

	const handleDistillNow = async () => {
		setDistillingManual(true);
		try {
			const next = await api.distillNow(cwd, agentType);
			setState(next);
		} catch {
			// Best-effort IPC mutation.
		} finally {
			setDistillingManual(false);
		}
	};

	const handlePolishNow = async () => {
		if (!sessionId || !api.polishNow) return;
		setPolishingManual(true);
		try {
			if (selfImproveMode !== 'polish-until-great') {
				setSelfImproveMode('polish-until-great');
			}
			const res = await api.polishNow({ sessionId, tabId, cwd, agentType });
			if (res?.state) setState(res.state);
			setOpen(false);
		} catch {
			// Best-effort IPC trigger.
		} finally {
			setPolishingManual(false);
		}
	};

	const prefixLabel = isPolishMode ? 'Polish' : 'Loop';
	const pillLabel = isOff
		? 'Loop Off'
		: isPaused
			? `${prefixLabel} v${version} · Paused`
			: isBusy
				? `${STATUS_LABELS[activeStatus]}...`
				: rollingScore !== null
					? `${prefixLabel} v${version} · ${rollingScore}%`
					: `${prefixLabel} v${version}`;

	const pillAccent = isOff || isPaused ? theme.colors.textDim : theme.colors.accent;

	return (
		<div ref={containerRef} className="relative inline-flex items-center">
			<button
				type="button"
				onClick={() => {
					const nextOpen = !open;
					setOpen(nextOpen);
					if (nextOpen) void refresh();
				}}
				className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium transition-colors hover:brightness-110"
				style={{
					backgroundColor:
						isOff || isPaused ? `${theme.colors.border}35` : `${theme.colors.accent}18`,
					border: `1px solid ${isOff || isPaused ? theme.colors.border : `${theme.colors.accent}48`}`,
					color: pillAccent,
				}}
				title="Auto-Optimize Recursive Self-Improvement Loop"
				aria-label="Auto-Optimize Recursive Self-Improvement Loop"
				aria-expanded={open}
				data-testid="self-improve-pill"
			>
				{isBusy ? (
					<Spinner className="w-3 h-3" style={{ color: pillAccent }} />
				) : (
					<Sparkles className="w-3 h-3 shrink-0" />
				)}
				<span className="whitespace-nowrap">{pillLabel}</span>
			</button>

			{open && (
				<div
					className="absolute right-0 top-full mt-2 w-96 max-w-[90vw] rounded-xl shadow-2xl border overflow-hidden z-50"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					data-testid="self-improve-popover"
				>
					{/* Header */}
					<div
						className="px-3.5 py-3 border-b flex items-start justify-between gap-2"
						style={{ borderColor: theme.colors.border }}
					>
						<div className="min-w-0">
							<div className="flex items-center gap-1.5 text-sm font-semibold">
								<Sparkles className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
								<span>Auto-Optimize Loop</span>
								<span
									className="text-2xs px-1.5 py-0.5 rounded font-mono"
									style={{
										backgroundColor: `${theme.colors.accent}20`,
										color: theme.colors.accent,
									}}
								>
									v{version}
								</span>
							</div>
							<p className="text-xs mt-0.5 truncate" style={{ color: theme.colors.textDim }}>
								{state?.lastActivity || 'Verifies tasks & distills rules automatically'}
							</p>
						</div>

						<div className="flex items-center gap-1 shrink-0">
							<button
								type="button"
								onClick={handleTogglePause}
								disabled={isOff}
								className="p-1.5 rounded-md border text-xs transition-colors hover:bg-white/5 disabled:opacity-40"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								title={
									isPaused ? 'Resume loop for this workspace' : 'Pause loop for this workspace'
								}
							>
								{isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
							</button>
							<button
								type="button"
								onClick={handleDistillNow}
								disabled={isOff || isBusy || (state?.totalRuns ?? 0) === 0}
								className="p-1.5 rounded-md border text-xs transition-colors hover:bg-white/5 disabled:opacity-40"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								title="Distill playbook rules from recent runs now"
							>
								<RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
							</button>
						</div>
					</div>

					{/* Mode segmented selector + stats strip */}
					<div
						className="px-3.5 py-2.5 border-b space-y-2.5"
						style={{ borderColor: theme.colors.border }}
					>
						<div
							className="grid grid-cols-4 gap-1 p-0.5 rounded-lg"
							style={{ backgroundColor: theme.colors.bgMain }}
						>
							{MODE_OPTIONS.map((opt) => {
								const active = selfImproveMode === opt.value;
								return (
									<button
										key={opt.value}
										type="button"
										onClick={() => setSelfImproveMode(opt.value)}
										className="px-2 py-1 rounded-md text-xs font-medium transition-colors"
										style={{
											backgroundColor: active ? theme.colors.accent : 'transparent',
											color: active ? theme.colors.accentForeground : theme.colors.textDim,
										}}
									>
										{opt.label}
									</button>
								);
							})}
						</div>

						{(selfImproveMode === 'verify-and-learn' || isPolishMode) && (
							<div className="flex items-center justify-between gap-2 text-xs">
								<label
									className="flex items-center gap-1.5"
									style={{ color: theme.colors.textDim }}
								>
									<span>{isPolishMode ? 'Target >= 95% · Max passes:' : 'Max passes:'}</span>
									<select
										aria-label="Max auto-fix passes"
										value={
											isPolishMode
												? Math.max(selfImproveMaxRefinements, 5)
												: selfImproveMaxRefinements
										}
										onChange={(e) => setSelfImproveMaxRefinements(Number(e.target.value))}
										className="px-1.5 py-0.5 rounded border text-xs font-mono outline-none"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										{[1, 2, 3, 4, 5, 6, 8, 10].map((n) => (
											<option key={n} value={n}>
												{n}
											</option>
										))}
									</select>
								</label>

								{sessionId && (
									<button
										type="button"
										onClick={() => void handlePolishNow()}
										disabled={isPaused || isBusy}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors hover:brightness-110 disabled:opacity-40"
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										title="Inspect the live browser tab + checks and kick off a Polish Until Great loop now"
										data-testid="self-improve-polish-now"
									>
										<Sparkles className="w-3 h-3" />
										<span>Polish Now</span>
									</button>
								)}
							</div>
						)}

						<div className="grid grid-cols-4 gap-1.5 text-center">
							{[
								{ label: 'Score', value: rollingScore !== null ? `${rollingScore}%` : '--' },
								{ label: 'Runs', value: String(state?.totalRuns ?? 0) },
								{ label: 'Auto-Fixes', value: String(state?.refinementsTriggered ?? 0) },
								{ label: 'Rules', value: String(rules.length) },
							].map((stat) => (
								<div
									key={stat.label}
									className="rounded-md py-1.5 px-1 border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<div className="text-xs font-mono font-semibold">{stat.value}</div>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										{stat.label}
									</div>
								</div>
							))}
						</div>
					</div>

					{/* Tabs */}
					<div
						className="flex border-b text-xs font-medium"
						style={{ borderColor: theme.colors.border }}
					>
						{(
							[
								{ id: 'rules', label: `Playbook (${rules.length})` },
								{ id: 'runs', label: `Runs (${evaluations.length})` },
								{ id: 'versions', label: `History (${snapshots.length})` },
							] as const
						).map((item) => (
							<button
								key={item.id}
								type="button"
								onClick={() => setTab(item.id)}
								className="flex-1 py-2 text-center border-b-2 transition-colors"
								style={{
									borderColor: tab === item.id ? theme.colors.accent : 'transparent',
									color: tab === item.id ? theme.colors.textMain : theme.colors.textDim,
								}}
							>
								{item.label}
							</button>
						))}
					</div>

					{/* Body */}
					<div className="max-h-72 overflow-y-auto p-3 space-y-2">
						{tab === 'rules' && (
							<>
								<form onSubmit={handleAddRule} className="space-y-1.5">
									<div className="flex gap-1.5">
										<input
											type="text"
											value={newRuleText}
											onChange={(e) => setNewRuleText(e.target.value)}
											placeholder="Add a rule (auto-injected into every turn)..."
											className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md border text-xs outline-none"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
										/>
										<button
											type="submit"
											disabled={!newRuleText.trim()}
											className="px-2.5 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1 disabled:opacity-40"
											style={{
												backgroundColor: theme.colors.accent,
												color: theme.colors.accentForeground,
											}}
										>
											<Plus className="w-3.5 h-3.5" />
											Add
										</button>
									</div>
									<div className="flex items-center gap-2 text-2xs">
										<select
											value={newRuleScope}
											onChange={(e) => setNewRuleScope(e.target.value as PlaybookRuleScope)}
											className="px-1.5 py-0.5 rounded border outline-none"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textDim,
											}}
										>
											<option value="workspace">Workspace</option>
											<option value="global">Global</option>
										</select>
										<select
											value={newRuleCategory}
											onChange={(e) => setNewRuleCategory(e.target.value as PlaybookRuleCategory)}
											className="px-1.5 py-0.5 rounded border outline-none"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textDim,
											}}
										>
											<option value="workflow">workflow</option>
											<option value="verification">verification</option>
											<option value="pitfall">pitfall</option>
											<option value="style">style</option>
										</select>
									</div>
								</form>

								{rules.length === 0 ? (
									<div
										className="text-xs text-center py-6 px-3 rounded-lg border border-dashed"
										style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
									>
										No rules learned yet. As your agent completes tasks and responds to feedback,
										Maestro will automatically distill reusable rules here.
									</div>
								) : (
									<div className="space-y-1.5">
										{rules.map((rule) => (
											<div
												key={rule.id}
												className="p-2 rounded-lg border flex items-start gap-2 text-xs"
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: theme.colors.border,
												}}
											>
												<div className="flex-1 min-w-0">
													<div className="flex items-center gap-1.5 mb-0.5">
														<span
															className="text-2xs px-1.5 py-0.5 rounded uppercase font-medium"
															style={{
																backgroundColor: `${theme.colors.accent}20`,
																color: theme.colors.accent,
															}}
														>
															{rule.category}
														</span>
														<span className="text-2xs" style={{ color: theme.colors.textDim }}>
															{rule.scope}
														</span>
													</div>
													<p className="leading-snug break-words">{rule.text}</p>
												</div>
												<div className="flex items-center gap-0.5 shrink-0">
													<button
														type="button"
														onClick={() => handleTogglePin(rule.id)}
														className="p-1 rounded hover:bg-white/5"
														title={
															rule.pinned ? 'Unpin rule' : 'Pin rule (preserve across updates)'
														}
														style={{
															color: rule.pinned ? theme.colors.accent : theme.colors.textDim,
														}}
													>
														<Pin className="w-3.5 h-3.5" />
													</button>
													<button
														type="button"
														onClick={() => handleDeleteRule(rule.id)}
														className="p-1 rounded hover:bg-white/5"
														title="Delete rule"
														style={{ color: theme.colors.textDim }}
													>
														<Trash2 className="w-3.5 h-3.5" />
													</button>
												</div>
											</div>
										))}
									</div>
								)}
							</>
						)}

						{tab === 'runs' &&
							(evaluations.length === 0 ? (
								<div
									className="text-xs text-center py-6 px-3 rounded-lg border border-dashed"
									style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
								>
									Completed agent turns will appear here with verification checks, scores, and
									extracted lessons.
								</div>
							) : (
								<div className="space-y-1.5">
									{evaluations.map((ev) => (
										<div
											key={ev.id}
											className="p-2 rounded-lg border text-xs space-y-1"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
										>
											<div className="flex items-center justify-between gap-2">
												<span className="font-medium truncate">{ev.promptSummary}</span>
												<span
													className="text-2xs font-mono font-bold px-1.5 py-0.5 rounded shrink-0"
													style={{
														backgroundColor: `${scoreBadgeColor(ev.score, theme)}22`,
														color: scoreBadgeColor(ev.score, theme),
													}}
												>
													{ev.score}%
												</span>
											</div>
											<p className="text-2xs" style={{ color: theme.colors.textDim }}>
												{ev.summary}
											</p>
											<div className="flex flex-wrap items-center gap-1.5">
												{ev.checks.map((c, idx) => (
													<span
														key={`${ev.id}-chk-${idx}`}
														className="inline-flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded"
														style={{
															backgroundColor: c.passed
																? `${theme.colors.success ?? '#22c55e'}1a`
																: `${theme.colors.error ?? '#ef4444'}1a`,
															color: c.passed
																? (theme.colors.success ?? '#22c55e')
																: (theme.colors.error ?? '#ef4444'),
														}}
													>
														{c.passed ? (
															<CheckCircle2 className="w-3 h-3" />
														) : (
															<XCircle className="w-3 h-3" />
														)}
														{c.name}
													</span>
												))}
												{ev.refinementAttempt > 0 && (
													<span
														className="text-2xs px-1.5 py-0.5 rounded"
														style={{
															backgroundColor: `${theme.colors.accent}1a`,
															color: theme.colors.accent,
														}}
													>
														auto-fix #{ev.refinementAttempt}
													</span>
												)}
												{ev.userCorrectionDetected && (
													<span
														className="inline-flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded"
														style={{
															backgroundColor: `${theme.colors.warning ?? '#f59e0b'}1f`,
															color: theme.colors.warning ?? '#f59e0b',
														}}
													>
														<AlertTriangle className="w-3 h-3" />
														corrected
													</span>
												)}
											</div>
										</div>
									))}
								</div>
							))}

						{tab === 'versions' &&
							(snapshots.length === 0 ? (
								<div
									className="text-xs text-center py-6 px-3 rounded-lg border border-dashed"
									style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
								>
									Playbook snapshots are recorded automatically on every update. Maestro also rolls
									back automatically if scores regress.
								</div>
							) : (
								<div className="space-y-1.5">
									{[...snapshots].reverse().map((snap) => (
										<div
											key={snap.version}
											className="p-2 rounded-lg border text-xs flex items-center justify-between gap-2"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
										>
											<div className="min-w-0">
												<div className="flex items-center gap-1.5">
													<span className="font-mono font-semibold">v{snap.version}</span>
													<span className="text-2xs" style={{ color: theme.colors.textDim }}>
														{snap.rules.length} rules
													</span>
													{snap.version === version && (
														<span
															className="text-2xs px-1.5 py-0.5 rounded"
															style={{
																backgroundColor: `${theme.colors.accent}20`,
																color: theme.colors.accent,
															}}
														>
															active
														</span>
													)}
												</div>
												<p className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
													{snap.reason}
												</p>
											</div>
											{snap.version !== version && (
												<button
													type="button"
													onClick={() => handleRollback(snap.version)}
													className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs hover:bg-white/5 shrink-0"
													style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
												>
													<RotateCcw className="w-3 h-3" />
													Restore
												</button>
											)}
										</div>
									))}
								</div>
							))}
					</div>
				</div>
			)}
		</div>
	);
});
