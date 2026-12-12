import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Cpu, Gauge, KeyRound, Layers, RefreshCw, Sparkles, Zap } from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import type { OmpCustomAgentEntry, OmpModelRoleEntry } from '../../../shared/ompWorkbench';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { isBridgeTransportReady, WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';
import { Modal } from '../ui/Modal';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useComposerInputStore } from '../../stores/composerInputStore';
import { notifyToast } from '../../stores/notificationStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';

interface OmpStackModalProps {
	theme: Theme;
	isOpen: boolean;
	session?: Session;
	activeTab?: AITab;
	onClose: () => void;
	onInsertIntoComposer?: (text: string) => void;
}

type StackTab = 'roles' | 'agents' | 'routing';

const DEFAULT_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Interactive OMP Stack Switcher (`Alt+Meta+Shift+M` / `/stack`).
 * Surfaces the user's real `~/.omp/agent/` config: modelRoles, live thinking
 * effort and Fast/Slow toggles, custom specialist agents from `agents/*.md`,
 * and read-only account routing / model system prompt visibility.
 */
export function OmpStackModal({
	theme,
	isOpen,
	session,
	activeTab,
	onClose,
	onInsertIntoComposer,
}: OmpStackModalProps) {
	const stackConfig = useOmpWorkbenchStore((s) => s.stackConfig);
	const stackConfigError = useOmpWorkbenchStore((s) => s.stackConfigError);
	const loadStackConfig = useOmpWorkbenchStore((s) => s.loadStackConfig);
	const sessionsMap = useOmpWorkbenchStore((s) => s.sessions);
	const switchModelRole = useOmpWorkbenchStore((s) => s.switchModelRole);
	const setMode = useOmpWorkbenchStore((s) => s.setMode);
	const setConfigOption = useOmpWorkbenchStore((s) => s.setConfigOption);
	const setThinkingLevel = useOmpWorkbenchStore((s) => s.setThinkingLevel);
	const setFastMode = useOmpWorkbenchStore((s) => s.setFastMode);
	const setSlowMode = useOmpWorkbenchStore((s) => s.setSlowMode);
	const stackShortcut = useSettingsStore((s) => s.shortcuts.ompStackSwitcher);
	const isPhone = usePhoneLayout();

	const providerId = session?.toolType ?? 'omp';
	const [tab, setTab] = useState<StackTab>('roles');
	const [agentFilter, setAgentFilter] = useState('');
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const agentFilterRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!isOpen) return;
		void loadStackConfig(providerId);
	}, [isOpen, providerId, loadStackConfig]);

	useEffect(() => {
		if (!isOpen || !stackConfigError) return;
		if (isBridgeTransportReady()) {
			void loadStackConfig(providerId, true);
			return;
		}
		const onBridgeState = () => {
			if (isBridgeTransportReady()) {
				void loadStackConfig(providerId, true);
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
	}, [isOpen, stackConfigError, providerId, loadStackConfig]);

	useEffect(() => {
		if (isOpen && tab === 'agents') {
			requestAnimationFrame(() => agentFilterRef.current?.focus());
		}
	}, [isOpen, tab]);

	const runtime = selectOmpRuntimeForTab(sessionsMap, session?.id, activeTab?.id);
	const liveState = runtime?.liveState;
	const processKey = session
		? activeTab
			? `${session.id}-ai-${activeTab.id}`
			: `${session.id}-ai`
		: undefined;

	const isOmpLike = providerId === 'omp' || providerId === 'pi';
	const isSkillsHarness = providerId === 'antigravity';
	const showThinkingAndFastBar =
		isOmpLike ||
		(liveState?.thinkingLevels?.length ?? 0) > 0 ||
		liveState?.fastModeActive !== undefined;

	const thinkingLevels = useMemo(() => {
		const levels = liveState?.thinkingLevels;
		return levels && levels.length > 0 ? levels : DEFAULT_THINKING_LEVELS;
	}, [liveState?.thinkingLevels]);

	const activeThinking =
		liveState?.thinkingLevel ?? activeTab?.customEffort ?? session?.customEffort ?? '';

	const activeModelSpec =
		liveState?.modelProvider && liveState?.modelId
			? `${liveState.modelProvider}/${liveState.modelId}`
			: (liveState?.modelId ?? activeTab?.customModel ?? session?.customModel ?? '');

	const filteredAgents = useMemo(() => {
		const agents = stackConfig?.agents ?? [];
		const q = agentFilter.trim().toLowerCase();
		if (!q) return agents;
		return agents.filter(
			(a) =>
				a.name.toLowerCase().includes(q) ||
				a.description.toLowerCase().includes(q) ||
				(a.model?.toLowerCase().includes(q) ?? false)
		);
	}, [stackConfig?.agents, agentFilter]);

	// Reset active tab when opening or switching CLI providers, and auto-select
	// Specialist Agents / Skills when the CLI has no role presets or live modes.
	const hasAutoSelectedTabRef = useRef(false);
	useEffect(() => {
		hasAutoSelectedTabRef.current = false;
		if (isOpen) {
			setTab('roles');
			setAgentFilter('');
		}
	}, [isOpen, providerId]);

	useEffect(() => {
		if (!isOpen || hasAutoSelectedTabRef.current || !stackConfig) return;
		const liveModesCount = liveState?.availableModes?.length ?? 0;
		const liveModelsCount = liveState?.availableModels?.length ?? 0;
		if (
			stackConfig.modelRoles.length === 0 &&
			liveModesCount === 0 &&
			liveModelsCount === 0 &&
			stackConfig.agents.length > 0
		) {
			setTab('agents');
		} else if (!isOmpLike && tab === 'routing') {
			setTab('roles');
		}
		hasAutoSelectedTabRef.current = true;
	}, [
		isOpen,
		isOmpLike,
		tab,
		stackConfig,
		liveState?.availableModes?.length,
		liveState?.availableModels?.length,
	]);

	if (!isOpen) return null;

	const handleSelectRole = async (role: OmpModelRoleEntry) => {
		setBusyKey(`role:${role.role}`);
		try {
			const fullModel =
				role.provider && role.modelId
					? `${role.provider}/${role.modelId}`
					: (role.modelId ?? role.spec);
			if (session && activeTab) {
				useSessionStore.getState().setSessions((prev) =>
					prev.map((s) =>
						s.id !== session.id
							? s
							: {
									...s,
									aiTabs: s.aiTabs.map((t) =>
										t.id === activeTab.id
											? {
													...t,
													customModel: fullModel,
													...(role.effort ? { customEffort: role.effort } : {}),
												}
											: t
									),
								}
					)
				);
			}
			if (runtime?.warm && processKey) {
				await switchModelRole(processKey, activeTab?.id, role);
			} else {
				notifyToast({
					type: 'info',
					title: `${getAgentDisplayName(providerId)} Role: ${role.role}`,
					message: `Next turn will use ${role.spec}`,
				});
			}
		} finally {
			setBusyKey(null);
		}
	};

	const handleSelectThinking = async (level: string) => {
		setBusyKey(`think:${level}`);
		try {
			if (session && activeTab) {
				useSessionStore.getState().setSessions((prev) =>
					prev.map((s) =>
						s.id !== session.id
							? s
							: {
									...s,
									aiTabs: s.aiTabs.map((t) =>
										t.id === activeTab.id ? { ...t, customEffort: level } : t
									),
								}
					)
				);
			}
			if (runtime?.warm && processKey) {
				await setThinkingLevel(processKey, activeTab?.id, level);
			}
		} finally {
			setBusyKey(null);
		}
	};

	const handleToggleFast = async () => {
		if (!runtime?.warm || !processKey) return;
		setBusyKey('fast');
		try {
			await setFastMode(processKey, activeTab?.id, !liveState?.fastModeEnabled);
		} finally {
			setBusyKey(null);
		}
	};

	const handleToggleSlow = async () => {
		if (!runtime?.warm || !processKey) return;
		setBusyKey('slow');
		try {
			await setSlowMode(processKey, activeTab?.id, !liveState?.slowModeEnabled);
		} finally {
			setBusyKey(null);
		}
	};

	const handleSelectAcpMode = async (modeId: string) => {
		if (!runtime?.warm || !processKey) return;
		setBusyKey(`mode:${modeId}`);
		try {
			await setMode(processKey, activeTab?.id, modeId);
		} finally {
			setBusyKey(null);
		}
	};

	const handleSelectAcpConfig = async (configId: string, value: string) => {
		if (!runtime?.warm || !processKey) return;
		setBusyKey(`cfg:${configId}:${value}`);
		try {
			await setConfigOption(processKey, activeTab?.id, configId, value);
		} finally {
			setBusyKey(null);
		}
	};

	const handleSelectAcpModel = async (modelId: string) => {
		setBusyKey(`model:${modelId}`);
		try {
			if (session && activeTab) {
				useSessionStore.getState().setSessions((prev) =>
					prev.map((s) =>
						s.id !== session.id
							? s
							: {
									...s,
									aiTabs: s.aiTabs.map((t) =>
										t.id === activeTab.id ? { ...t, customModel: modelId } : t
									),
								}
					)
				);
			}
			if (runtime?.warm && processKey) {
				await switchModelRole(processKey, activeTab?.id, {
					role: modelId,
					spec: modelId,
					modelId,
				});
			}
		} finally {
			setBusyKey(null);
		}
	};

	const handleInsertAgent = (agent: OmpCustomAgentEntry, parallelSwarm = false) => {
		const starter = isSkillsHarness
			? `Use the ${agent.name} skill to `
			: parallelSwarm
				? `Run 3 ${agent.name} agents in parallel to review this work and synthesize findings.`
				: `Use the ${agent.name} agent to `;
		if (onInsertIntoComposer) {
			onInsertIntoComposer(starter);
		} else {
			useComposerInputStore
				.getState()
				.setAiValue((prev) => (prev.trim() ? `${prev.trim()}\n\n${starter}` : starter));
			setTimeout(() => {
				const textarea = document.querySelector<HTMLTextAreaElement>(
					'textarea[data-testid="chat-composer-textarea"], textarea[data-testid="input-textarea"], textarea'
				);
				textarea?.focus();
				if (textarea) {
					const end = textarea.value.length;
					textarea.setSelectionRange(end, end);
				}
			}, 25);
		}
		onClose();
	};

	const shortcutLabel = stackShortcut?.keys?.length ? formatShortcutKeys(stackShortcut.keys) : '';

	const handleEscape = () => {
		if (tab === 'agents' && agentFilter.trim()) {
			setAgentFilter('');
			return;
		}
		onClose();
	};

	const rawProviderTitle = stackConfig?.providerLabel || getAgentDisplayName(providerId);
	const providerTitle = rawProviderTitle.replace(/\s*\(ACP\)\s*/gi, '').trim();

	const modalFooter = (
		<div
			className="w-full flex items-center justify-between gap-3 text-xs-plus select-none"
			style={{ color: theme.colors.textDim }}
		>
			<span className="truncate min-w-0">
				Config: {stackConfig?.ompConfigDir ?? '~/.omp/agent'} · Esc close
			</span>
			{shortcutLabel && (
				<span className="shrink-0 whitespace-nowrap">Shortcut: {shortcutLabel}</span>
			)}
		</div>
	);

	return (
		<Modal
			theme={theme}
			title={
				isPhone ? `${providerTitle} · Roles & Modes` : `${providerTitle} · Roles, Modes & Agents`
			}
			subtitle={
				isPhone
					? undefined
					: runtime?.warm
						? `Warm session · ${activeModelSpec || 'default'}`
						: undefined
			}
			priority={MODAL_PRIORITIES.OMP_STACK_SWITCHER}
			onClose={onClose}
			onEscape={handleEscape}
			headerIcon={<Layers className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={840}
			scaleWidthWithFont={false}
			defaultSize={{ width: 840, height: 640 }}
			minSize={{ width: 580, height: 420 }}
			maxHeight="88vh"
			closeOnBackdropClick={true}
			contentClassName="p-4 flex flex-col flex-1 min-h-0 overflow-hidden"
			footer={isPhone ? undefined : modalFooter}
			resizeKey="omp-stack-switcher"
		>
			<div className="select-none flex flex-col gap-3 flex-1 min-h-0">
				{/* Top tab strip + refresh */}
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none min-w-0">
						{(
							[
								{
									id: 'roles',
									label: isPhone
										? `Roles (${stackConfig?.modelRoles.length ?? 0})`
										: `Roles & Effort (${stackConfig?.modelRoles.length ?? 0})`,
									icon: <Cpu className="w-3.5 h-3.5 shrink-0" />,
								},
								{
									id: 'agents',
									label: isSkillsHarness
										? `Skills (${stackConfig?.agents.length ?? 0})`
										: isPhone
											? `Agents (${stackConfig?.agents.length ?? 0})`
											: `Specialist Agents (${stackConfig?.agents.length ?? 0})`,
									icon: <Bot className="w-3.5 h-3.5 shrink-0" />,
								},
								...(isOmpLike
									? [
											{
												id: 'routing' as const,
												label: isPhone ? 'Routing' : 'Routing & Prompts',
												icon: <KeyRound className="w-3.5 h-3.5 shrink-0" />,
											},
										]
									: []),
							] as const
						).map((item) => (
							<button
								key={item.id}
								type="button"
								onClick={() => setTab(item.id)}
								className="px-2.5 py-1.5 sm:py-1 rounded text-xs font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
								style={{
									backgroundColor: tab === item.id ? `${theme.colors.accent}22` : 'transparent',
									color: tab === item.id ? theme.colors.accent : theme.colors.textDim,
									border: `1px solid ${tab === item.id ? theme.colors.accent : theme.colors.border}`,
								}}
							>
								{item.icon}
								{item.label}
							</button>
						))}
					</div>

					<button
						type="button"
						onClick={() => void loadStackConfig(providerId, true)}
						className="px-2 py-1 rounded text-xs flex items-center gap-1 hover:bg-[var(--bg-hover-wash)] transition-colors"
						style={{ color: theme.colors.textDim, border: `1px solid ${theme.colors.border}` }}
						title="Reload harness config from disk"
					>
						<RefreshCw className="w-3 h-3" />
						Reload
					</button>
				</div>

				{stackConfigError && (
					<div
						role="alert"
						className="rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-xs shrink-0"
						style={{
							borderColor: `${theme.colors.error}55`,
							backgroundColor: `${theme.colors.error}12`,
							color: theme.colors.error,
						}}
					>
						<span className="min-w-0 truncate">{stackConfigError}</span>
						<button
							type="button"
							onClick={() => void loadStackConfig(providerId, true)}
							className="px-2 py-1 rounded text-xs font-medium border shrink-0 hover:bg-[var(--bg-hover-wash)]"
							style={{
								borderColor: `${theme.colors.error}55`,
								color: theme.colors.textMain,
							}}
						>
							Retry
						</button>
					</div>
				)}

				{tab === 'roles' && (
					<div className="flex flex-col gap-3 flex-1 min-h-0 overflow-hidden">
						{/* Thinking effort + Fast/Slow controls (shown for harnesses that support them) */}
						{showThinkingAndFastBar && (
							<div
								className="rounded-lg border p-3 flex flex-wrap items-center justify-between gap-3 shrink-0"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								<div className="flex flex-wrap items-center gap-1.5">
									<span
										className="text-xs font-medium mr-1"
										style={{ color: theme.colors.textDim }}
									>
										Thinking:
									</span>
									{thinkingLevels.map((level) => {
										const isSelected = activeThinking.toLowerCase() === level.toLowerCase();
										return (
											<button
												key={level}
												type="button"
												disabled={busyKey === `think:${level}`}
												onClick={() => void handleSelectThinking(level)}
												className="px-2 py-0.5 rounded text-xs font-mono transition-colors"
												style={{
													backgroundColor: isSelected
														? `${theme.colors.accent}26`
														: `${theme.colors.border}40`,
													color: isSelected ? theme.colors.accent : theme.colors.textMain,
													border: `1px solid ${isSelected ? theme.colors.accent : 'transparent'}`,
												}}
											>
												{level}
											</button>
										);
									})}
								</div>

								{isOmpLike && (
									<div className="flex items-center gap-1.5">
										<button
											type="button"
											disabled={!runtime?.warm || busyKey === 'fast'}
											onClick={() => void handleToggleFast()}
											className="px-2.5 py-1 rounded text-xs font-medium flex items-center gap-1 disabled:opacity-40"
											style={{
												backgroundColor: liveState?.fastModeActive
													? `${theme.colors.warning}24`
													: `${theme.colors.border}40`,
												color: liveState?.fastModeActive
													? theme.colors.warning
													: theme.colors.textMain,
												border: `1px solid ${liveState?.fastModeActive ? theme.colors.warning : theme.colors.border}`,
											}}
											title={
												runtime?.warm
													? 'Toggle OMP Fast Mode on this warm session'
													: 'Start a turn first to toggle Fast Mode live'
											}
										>
											<Zap className="w-3 h-3" />
											Fast {liveState?.fastModeActive ? 'ON' : 'OFF'}
										</button>

										{liveState?.slowModeSupported && (
											<button
												type="button"
												disabled={!runtime?.warm || busyKey === 'slow'}
												onClick={() => void handleToggleSlow()}
												className="px-2.5 py-1 rounded text-xs font-medium flex items-center gap-1 disabled:opacity-40"
												style={{
													backgroundColor: liveState?.slowModeEnabled
														? `${theme.colors.accent}24`
														: `${theme.colors.border}40`,
													color: liveState?.slowModeEnabled
														? theme.colors.accent
														: theme.colors.textMain,
													border: `1px solid ${liveState?.slowModeEnabled ? theme.colors.accent : theme.colors.border}`,
												}}
											>
												<Gauge className="w-3 h-3" />
												Slow {liveState?.slowModeEnabled ? 'ON' : 'OFF'}
											</button>
										)}
									</div>
								)}
							</div>
						)}

						{/* Live ACP Modes (e.g. Antigravity Default / Accept edits / Plan) */}
						{(liveState?.availableModes?.length ?? 0) > 0 && (
							<div
								className="rounded-lg border p-3 shrink-0 space-y-2"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Live ACP Session Mode
								</div>
								<div className="flex flex-wrap gap-1.5">
									{liveState!.availableModes!.map((mode) => {
										const isActive = liveState?.currentModeId === mode.id;
										return (
											<button
												key={mode.id}
												type="button"
												disabled={!runtime?.warm || busyKey === `mode:${mode.id}`}
												onClick={() => void handleSelectAcpMode(mode.id)}
												className="px-2.5 py-1 rounded text-xs font-medium transition-all hover:brightness-110 disabled:opacity-50"
												style={{
													backgroundColor: isActive
														? `${theme.colors.accent}24`
														: `${theme.colors.border}40`,
													color: isActive ? theme.colors.accent : theme.colors.textMain,
													border: `1px solid ${isActive ? theme.colors.accent : theme.colors.border}`,
												}}
												title={mode.description ?? mode.name}
											>
												{mode.name}
											</button>
										);
									})}
								</div>
							</div>
						)}

						{/* Live ACP Config Options (e.g. Antigravity Model / Reasoning Effort) */}
						{(liveState?.configOptions?.length ?? 0) > 0 && (
							<div
								className="rounded-lg border p-3 shrink-0 space-y-2.5"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Live ACP Session Options
								</div>
								{liveState!.configOptions!.map((opt) => (
									<div key={opt.id} className="flex flex-wrap items-center gap-1.5">
										<span
											className="text-xs font-medium mr-1 min-w-[72px]"
											style={{ color: theme.colors.textDim }}
										>
											{opt.name}:
										</span>
										{opt.options.map((choice) => {
											const isActive = opt.currentValue === choice.value;
											return (
												<button
													key={choice.value}
													type="button"
													disabled={!runtime?.warm || busyKey === `cfg:${opt.id}:${choice.value}`}
													onClick={() => void handleSelectAcpConfig(opt.id, choice.value)}
													className="px-2 py-0.5 rounded text-xs font-mono transition-colors"
													style={{
														backgroundColor: isActive
															? `${theme.colors.accent}24`
															: `${theme.colors.border}40`,
														color: isActive ? theme.colors.accent : theme.colors.textMain,
														border: `1px solid ${isActive ? theme.colors.accent : 'transparent'}`,
													}}
												>
													{choice.name}
												</button>
											);
										})}
									</div>
								))}
							</div>
						)}

						{/* Configured modelRoles or Live ACP availableModels */}
						{(stackConfig?.modelRoles.length ?? 0) === 0 &&
						(liveState?.availableModels?.length ?? 0) > 0 ? (
							<div
								className="rounded-lg border divide-y overflow-y-auto flex-1 min-h-0"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								{liveState!.availableModels!.map((m) => {
									const isCurrent = activeModelSpec.toLowerCase() === m.id.toLowerCase();
									return (
										<div
											key={m.id}
											className="px-3 py-2 flex items-center justify-between gap-3"
											style={{ borderColor: theme.colors.border }}
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2">
													<span
														className="text-xs font-semibold"
														style={{ color: theme.colors.textMain }}
													>
														{m.name}
													</span>
													{isCurrent && (
														<span
															className="text-2xs px-1.5 py-0.5 rounded font-semibold uppercase"
															style={{
																backgroundColor: `${theme.colors.success}20`,
																color: theme.colors.success,
															}}
														>
															Active
														</span>
													)}
												</div>
												<div
													className="text-xs-plus font-mono truncate select-text mt-0.5"
													style={{ color: theme.colors.textDim }}
												>
													{m.id}
												</div>
											</div>
											<button
												type="button"
												disabled={busyKey === `model:${m.id}`}
												onClick={() => void handleSelectAcpModel(m.id)}
												className="px-2.5 py-1 rounded text-xs font-medium shrink-0 transition-all hover:brightness-110 disabled:opacity-50"
												style={{
													backgroundColor: `${theme.colors.accent}20`,
													color: theme.colors.accent,
													border: `1px solid ${theme.colors.accent}55`,
												}}
											>
												{busyKey === `model:${m.id}` ? 'Switching...' : 'Use Model'}
											</button>
										</div>
									);
								})}
							</div>
						) : (stackConfig?.modelRoles.length ?? 0) === 0 ? (
							<div
								className="rounded-lg border p-6 text-center text-xs"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
									color: theme.colors.textDim,
								}}
							>
								{isOmpLike
									? `No modelRoles found in ${stackConfig?.ompConfigDir ?? '~/.omp/agent'}/config.yml.`
									: `No custom role presets configured for ${getAgentDisplayName(providerId)}. Use the composer model or effort picker to switch models directly.`}
							</div>
						) : (
							<div
								className="rounded-lg border divide-y overflow-y-auto flex-1 min-h-0"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								{stackConfig!.modelRoles.map((role) => {
									const fullModel =
										role.provider && role.modelId
											? `${role.provider}/${role.modelId}`
											: (role.modelId ?? role.spec);
									const isCurrent =
										activeModelSpec.toLowerCase() === fullModel.toLowerCase() ||
										(role.modelId &&
											liveState?.modelId?.toLowerCase() === role.modelId.toLowerCase());
									return (
										<div
											key={role.role}
											className="px-3 py-2 flex items-center justify-between gap-3"
											style={{ borderColor: theme.colors.border }}
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2">
													<span
														className="text-xs font-semibold font-mono"
														style={{ color: theme.colors.textMain }}
													>
														{role.role}
													</span>
													{isCurrent && (
														<span
															className="text-2xs px-1.5 py-0.5 rounded font-semibold uppercase"
															style={{
																backgroundColor: `${theme.colors.success}20`,
																color: theme.colors.success,
															}}
														>
															Active
														</span>
													)}
													{role.effort && (
														<span
															className="text-2xs px-1.5 py-0.5 rounded font-mono"
															style={{
																backgroundColor: `${theme.colors.accent}18`,
																color: theme.colors.accent,
															}}
														>
															{role.effort}
														</span>
													)}
												</div>
												<div
													className="text-xs-plus font-mono truncate select-text mt-0.5"
													style={{ color: theme.colors.textDim }}
												>
													{role.spec}
												</div>
											</div>
											{isCurrent ? (
												<span
													className="px-2.5 py-1 rounded text-xs font-medium shrink-0"
													style={{
														backgroundColor: `${theme.colors.success}18`,
														color: theme.colors.success,
														border: `1px solid ${theme.colors.success}44`,
													}}
												>
													Active
												</span>
											) : (
												<button
													type="button"
													disabled={busyKey === `role:${role.role}`}
													onClick={() => void handleSelectRole(role)}
													className="px-2.5 py-1 rounded text-xs font-medium shrink-0 transition-all hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed"
													style={{
														backgroundColor: `${theme.colors.accent}20`,
														color: theme.colors.accent,
														border: `1px solid ${theme.colors.accent}55`,
													}}
												>
													{busyKey === `role:${role.role}` ? 'Switching...' : 'Use Role'}
												</button>
											)}
										</div>
									);
								})}
							</div>
						)}
					</div>
				)}

				{tab === 'agents' && (
					<div className="flex flex-col gap-2.5 flex-1 min-h-0">
						<input
							ref={agentFilterRef}
							type="text"
							value={agentFilter}
							onChange={(e) => setAgentFilter(e.target.value)}
							placeholder={
								isSkillsHarness
									? 'Filter skills...'
									: isPhone
										? 'Filter agents...'
										: 'Filter specialist agents by name, model, or description...'
							}
							className="w-full px-3 py-1.5 rounded text-xs outline-none select-text shrink-0"
							style={{
								backgroundColor: theme.colors.bgMain,
								color: theme.colors.textMain,
								border: `1px solid ${theme.colors.border}`,
							}}
						/>

						{filteredAgents.length === 0 ? (
							<div
								className="rounded-lg border p-6 text-center text-xs"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
									color: theme.colors.textDim,
								}}
							>
								No custom agents found in {stackConfig?.ompConfigDir ?? '~/.omp/agent'}/agents/.
							</div>
						) : (
							<div
								className="rounded-lg border divide-y overflow-y-auto flex-1 min-h-0"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								{filteredAgents.map((agent) => (
									<div
										key={agent.name}
										className="px-3 py-2.5 flex items-start justify-between gap-3"
										style={{ borderColor: theme.colors.border }}
									>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-2 flex-wrap">
												<span
													className="text-xs font-semibold font-mono"
													style={{ color: theme.colors.textMain }}
												>
													{agent.name}
												</span>
												{agent.model && (
													<span
														className="text-2xs px-1.5 py-0.5 rounded font-mono"
														style={{
															backgroundColor: `${theme.colors.accent}18`,
															color: theme.colors.accent,
														}}
													>
														{agent.model}
													</span>
												)}
												{agent.thinkingLevel && (
													<span
														className="text-2xs px-1.5 py-0.5 rounded font-mono"
														style={{
															backgroundColor: `${theme.colors.border}55`,
															color: theme.colors.textDim,
														}}
													>
														effort:{agent.thinkingLevel}
													</span>
												)}
											</div>
											<p
												className="text-xs-plus mt-1 select-text line-clamp-2"
												style={{ color: theme.colors.textDim }}
											>
												{agent.description}
											</p>
										</div>

										<div className="flex items-center gap-1.5 shrink-0">
											<button
												type="button"
												onClick={() => handleInsertAgent(agent, false)}
												className="px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded text-xs font-medium transition-all hover:brightness-110"
												style={{
													backgroundColor: `${theme.colors.accent}20`,
													color: theme.colors.accent,
													border: `1px solid ${theme.colors.accent}55`,
												}}
												title={
													isSkillsHarness
														? `Insert ${agent.name} skill prompt into composer`
														: `Insert delegation starter for ${agent.name} into composer`
												}
											>
												{isSkillsHarness ? 'Use Skill' : 'Delegate'}
											</button>
											{!isSkillsHarness && (
												<button
													type="button"
													onClick={() => handleInsertAgent(agent, true)}
													className="px-2.5 sm:px-2 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded text-xs font-medium flex items-center gap-1 transition-all hover:bg-[var(--bg-hover-wash)]"
													style={{
														backgroundColor: `${theme.colors.border}40`,
														color: theme.colors.textMain,
														border: `1px solid ${theme.colors.border}`,
													}}
													title={`Insert 3x parallel ${agent.name} review starter into composer`}
												>
													<Sparkles className="w-3 h-3" />
													3x
												</button>
											)}
										</div>
									</div>
								))}
							</div>
						)}
					</div>
				)}

				{tab === 'routing' && (
					<div className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto">
						{/* Runtime settings summary */}
						<div
							className="rounded-lg border p-3 grid grid-cols-3 gap-3 text-xs"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgMain,
							}}
						>
							<div>
								<div className="text-2xs uppercase" style={{ color: theme.colors.textDim }}>
									Steering Mode
								</div>
								<div className="font-mono mt-0.5" style={{ color: theme.colors.textMain }}>
									{stackConfig?.steeringMode ?? 'default'}
								</div>
							</div>
							<div>
								<div className="text-2xs uppercase" style={{ color: theme.colors.textDim }}>
									Interrupt Mode
								</div>
								<div className="font-mono mt-0.5" style={{ color: theme.colors.textMain }}>
									{stackConfig?.interruptMode ?? 'default'}
								</div>
							</div>
							<div>
								<div className="text-2xs uppercase" style={{ color: theme.colors.textDim }}>
									Auto-Compact Threshold
								</div>
								<div className="font-mono mt-0.5" style={{ color: theme.colors.textMain }}>
									{stackConfig?.compactionThresholdPercent
										? `${stackConfig.compactionThresholdPercent}%`
										: 'default'}
								</div>
							</div>
						</div>

						{/* Account routing bindings */}
						<div
							className="rounded-lg border p-3"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgMain,
							}}
						>
							<div className="text-xs font-semibold mb-2" style={{ color: theme.colors.textMain }}>
								Account Routing (account-routing.json)
							</div>
							{(stackConfig?.accountBindings.length ?? 0) === 0 ? (
								<div className="text-xs-plus" style={{ color: theme.colors.textDim }}>
									No account-routing.json overrides detected.
								</div>
							) : (
								<div className="space-y-1.5">
									{stackConfig!.accountBindings.map((b) => (
										<div
											key={`${b.pattern}:${b.account}`}
											className="flex items-center justify-between gap-2 text-xs-plus font-mono select-text"
										>
											<span style={{ color: theme.colors.textMain }}>{b.pattern}</span>
											<span style={{ color: theme.colors.accent }}>{b.account}</span>
										</div>
									))}
								</div>
							)}
						</div>

						{/* Per-model system prompt overrides */}
						<div
							className="rounded-lg border p-3"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgMain,
							}}
						>
							<div className="text-xs font-semibold mb-2" style={{ color: theme.colors.textMain }}>
								Per-Model System Prompts (system-prompts/models.json)
							</div>
							{(stackConfig?.modelPrompts.length ?? 0) === 0 ? (
								<div className="text-xs-plus" style={{ color: theme.colors.textDim }}>
									No per-model system prompt overrides detected.
								</div>
							) : (
								<div className="space-y-2">
									{stackConfig!.modelPrompts.map((p) => (
										<div key={p.pattern} className="text-xs-plus select-text">
											<div
												className="font-mono font-semibold"
												style={{ color: theme.colors.accent }}
											>
												{p.pattern}
											</div>
											<div style={{ color: theme.colors.textDim }}>{p.preview}</div>
										</div>
									))}
								</div>
							)}
						</div>
					</div>
				)}
			</div>
		</Modal>
	);
}
