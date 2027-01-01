import { memo, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, RefreshCw, Star } from 'lucide-react';
import { Spinner } from '../../ui/Spinner';
import type { Session, Theme, ThinkingMode } from '../../../types';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { useDaybreakSwitch } from '../../../hooks/agent/useCodexDaybreak';
import { useAnchoredMenuPosition } from '../../../hooks/ui/useAnchoredMenuPosition';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { COMPOSER_CARD } from '../../../utils/composerCard';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import {
	studioEffortName,
	studioModelName,
	studioResolvedModelParts,
} from '../../../utils/modelFamily';
import { DaybreakSwitchRow } from '../../shared/CodexDaybreak';
import type { ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';
import { shortcutSuffix } from '../../ui/ShortcutHint';
import { ModelChoices } from './ModelChoices';
import {
	useSessionProviderOptions,
	type SessionProviderOptions,
} from './useSessionProviderOptions';

const THINKING_CHOICES: { value: ThinkingMode; label: string }[] = [
	{ value: 'off', label: 'Hidden' },
	{ value: 'on', label: 'While it works' },
	{ value: 'sticky', label: 'Always' },
];

/** A short set of choices on one line. The arrow keys walk it; Enter or Space picks. */
function Choices<T extends string>({
	label,
	options,
	value,
	onPick,
}: {
	label: string;
	options: readonly { value: T; label: string; title?: string }[];
	value: T;
	onPick: (value: T) => void;
}) {
	const id = useId();
	const step = (event: KeyboardEvent<HTMLDivElement>) => {
		const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
		if (!by) return;
		event.preventDefault();
		const buttons = [...event.currentTarget.querySelectorAll('button')];
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		buttons[(at + by + buttons.length) % buttons.length].focus();
	};
	return (
		<div data-studio-run-row>
			<h3 id={id}>{label}</h3>
			<div role="radiogroup" aria-labelledby={id} onKeyDown={step}>
				{options.map((option) => (
					<button
						key={option.value}
						type="button"
						role="radio"
						aria-checked={option.value === value}
						tabIndex={option.value === value ? 0 : -1}
						title={option.title}
						onClick={() => onPick(option.value)}
					>
						{option.label}
					</button>
				))}
			</div>
		</div>
	);
}

/** The agents this thread can run on. Mid-thread, the notice says what a switch hands over. */
function ProviderChoices({
	session,
	options,
}: {
	session: Session;
	options: SessionProviderOptions;
}) {
	const {
		activeTab,
		visibleTabCount,
		agentsDetected,
		switchBlocker,
		isDisabled,
		hasPriorTurns,
		providerChoices,
		effectiveDefaultCli,
		setDefaultCli,
		selectProvider,
	} = options;
	const id = useId();
	const note = switchBlocker
		? switchBlocker
		: !agentsDetected
			? 'Looking for installed agents'
			: hasPriorTurns
				? visibleTabCount > 1
					? 'A switch moves every chat here and hands over what was said'
					: 'A switch hands over what was said so far'
				: null;
	return (
		<section data-studio-run-providers aria-labelledby={id}>
			<h3 id={id}>Agent</h3>
			<ul role="radiogroup" aria-labelledby={id}>
				{providerChoices.map((provider) => {
					const name = getAgentDisplayName(provider);
					const isDefault = provider === effectiveDefaultCli;
					const resumes =
						provider !== session.toolType &&
						!!activeTab?.providerSessions?.[provider]?.agentSessionId;
					return (
						<li key={provider} data-provider-row={provider}>
							<button
								type="button"
								role="radio"
								aria-checked={provider === session.toolType}
								disabled={isDisabled}
								data-provider-option={provider}
								onClick={() => selectProvider(provider)}
							>
								{name}
								{resumes && <span>resumes</span>}
							</button>
							<button
								type="button"
								aria-pressed={isDefault}
								title={isDefault ? 'Starts new threads' : `Start new threads with ${name}`}
								aria-label={isDefault ? `${name} is default CLI` : `Set ${name} as default CLI`}
								onClick={() => setDefaultCli(provider)}
							>
								<Star size={13} fill={isDefault ? 'currentColor' : 'none'} />
							</button>
						</li>
					);
				})}
			</ul>
			{note && <p>{note}</p>}
		</section>
	);
}

interface StudioRunPickerProps {
	theme: Theme;
	/** Absent in a group chat, which has no agent of its own to switch. */
	session?: Session;
	agentId?: string;
	/** The surface lets a person choose model and effort. */
	offersModel: boolean;
	loading?: boolean;
	currentModel?: string;
	/** Where the model runs when a model source is in force: named instead of the provider's model. */
	runOn?: string;
	/** The tab's model source, to list and pick source models under the provider's. */
	modelSources?: ModelSourceMenuBinding;
	/** Tooltip for the Auto model choice, when `availableModels` offers it. */
	autoModelTitle?: string;
	currentEffort?: string;
	lastReportedModel?: string;
	cliDefaultModel?: string;
	cliDefaultEffort?: string;
	availableModels: string[];
	availableEfforts: string[];
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	onModelChange?: (model: string) => void;
	onEffortChange?: (effort: string) => void;
	onRefreshModels?: () => void;
	refreshingModels?: boolean;
	thinkingMode?: ThinkingMode;
	onThinkingModeChange?: (mode: ThinkingMode) => void;
	thinkingKeys?: string[];
	/** The full-screen model and effort switcher. */
	switcherKeys?: string[];
}

/**
 * What answers the next message: the agent, its model and how hard it thinks,
 * named by one control and changed in one panel. A choice applies at once and
 * the panel stays, so the three can be set together.
 */
export const StudioRunPicker = memo(function StudioRunPicker({
	theme,
	session,
	agentId,
	offersModel,
	loading,
	currentModel,
	runOn,
	modelSources,
	autoModelTitle,
	currentEffort,
	lastReportedModel,
	cliDefaultModel,
	cliDefaultEffort,
	availableModels,
	availableEfforts,
	daybreak,
	onDaybreakChange,
	onModelChange,
	onEffortChange,
	onRefreshModels,
	refreshingModels,
	thinkingMode,
	onThinkingModeChange,
	thinkingKeys,
	switcherKeys,
}: StudioRunPickerProps) {
	const [open, setOpen] = useState(false);
	const [listedModels, setListedModels] = useState(0);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const canSwitch = !!session && session.toolType !== 'terminal';
	const providerOptions = useSessionProviderOptions(session, canSwitch);
	const daybreakSwitch = useDaybreakSwitch(daybreak, currentModel ?? '', onDaybreakChange);

	const close = () => {
		setOpen(false);
		triggerRef.current?.focus();
	};
	useEventListener(
		'mousedown',
		(event) => {
			const target = event.target as Node;
			if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
			setOpen(false);
		},
		{ target: document, enabled: open }
	);
	useEventListener(
		'keydown',
		(event) => {
			if ((event as globalThis.KeyboardEvent).key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			close();
		},
		{ target: document, enabled: open, capture: true }
	);

	const provider = session?.toolType ?? agentId;
	const agentName = provider ? getAgentDisplayName(provider) : '';
	const inheritedModel = lastReportedModel || cliDefaultModel;
	const picksModel = offersModel && !!onModelChange;
	// A source names where the model runs, so it stands alone, with no provider before it.
	const modelParts =
		!runOn && picksModel && (currentModel || inheritedModel)
			? studioResolvedModelParts(currentModel, inheritedModel)
			: null;
	const model = runOn ?? modelParts?.model ?? '';
	const modelProvider = modelParts?.provider ?? null;
	const hasEfforts = offersModel && !!onEffortChange && availableEfforts.some((e) => e !== '');
	const effort = hasEfforts ? currentEffort || cliDefaultEffort : '';
	if (!canSwitch && !picksModel && !hasEfforts && !runOn) return null;

	const says = [
		`${agentName}${model ? ` runs ${runOn ?? (currentModel || inheritedModel)}` : ' picks its own model'}`,
		hasEfforts && (effort ? `${studioEffortName(effort)} effort` : 'default effort'),
	]
		.filter(Boolean)
		.join(', ');

	const sections: ReactNode = (
		<>
			{canSwitch && <ProviderChoices session={session} options={providerOptions} />}
			{picksModel && (
				<section data-studio-run-models aria-label="Model">
					<h3>
						Model
						{onRefreshModels && (
							<button
								type="button"
								onClick={onRefreshModels}
								disabled={refreshingModels}
								title="Read the model list again"
								aria-label="Refresh model list"
								aria-busy={refreshingModels}
							>
								{refreshingModels ? (
									<Spinner size={13} icon={RefreshCw} decorative />
								) : (
									<RefreshCw size={13} />
								)}
							</button>
						)}
					</h3>
					{runOn && !modelSources && (
						<p className="px-3 py-2 text-xs">
							This source overrides the models below. Change it in Edit Agent &gt; Models.
						</p>
					)}
					{daybreak && (
						<DaybreakSwitchRow
							theme={theme}
							on={daybreak.on}
							onToggle={daybreakSwitch.toggle}
							refusal={daybreakSwitch.refusal}
							className="px-3 py-2"
						/>
					)}
					<ModelChoices
						// Another agent brings another list, and an empty filter.
						key={provider}
						theme={theme}
						studio
						availableModels={availableModels}
						currentModel={currentModel}
						defaultNote={
							inheritedModel
								? `${studioModelName(inheritedModel)}, as ${agentName} last ran`
								: `${agentName} decides`
						}
						autoModelTitle={autoModelTitle}
						daybreak={daybreak}
						modelSources={modelSources}
						onListedChange={setListedModels}
						onPick={onModelChange}
						onKeyboardClose={close}
					/>
				</section>
			)}
			{hasEfforts && (
				<Choices
					label="Effort"
					options={availableEfforts.map((value) => ({
						value,
						label: studioEffortName(value),
						title: value
							? undefined
							: cliDefaultEffort
								? `${studioEffortName(cliDefaultEffort)}, from ${agentName}`
								: `${agentName} decides`,
					}))}
					value={currentEffort ?? ''}
					onPick={onEffortChange}
				/>
			)}
			{thinkingMode !== undefined && onThinkingModeChange && (
				<Choices
					label="Thinking"
					options={THINKING_CHOICES.map((choice) => ({
						...choice,
						title: thinkingKeys?.length ? `Change${shortcutSuffix(thinkingKeys)}` : undefined,
					}))}
					value={thinkingMode}
					onPick={onThinkingModeChange}
				/>
			)}
		</>
	);

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				data-studio-run
				data-tour="model-selector"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-busy={loading || undefined}
				aria-label={`${says}. Change`}
				title={`${says}. Change${shortcutSuffix(switcherKeys)}`}
				onClick={() => setOpen((shown) => !shown)}
			>
				{agentName && <span data-studio-run-agent>{agentName}</span>}
				{model && (
					<span data-studio-run-identity>
						{modelProvider && (
							<>
								<span data-studio-run-provider>{modelProvider}</span>
								<span data-studio-run-slash aria-hidden="true">
									/
								</span>
							</>
						)}
						<span data-studio-run-model>{model}</span>
					</span>
				)}
				{effort && <span data-studio-run-effort>{studioEffortName(effort).toLowerCase()}</span>}
				<ChevronDown size={13} aria-hidden="true" />
			</button>
			{open &&
				createPortal(
					<RunPanel
						theme={theme}
						anchorRef={triggerRef}
						panelRef={panelRef}
						// What changes its height: the filter, and the efforts another agent or model offers.
						contentKey={`${provider}:${listedModels}:${availableEfforts.length}`}
					>
						{sections}
					</RunPanel>,
					document.body
				)}
		</>
	);
});

function RunPanel({
	theme,
	anchorRef,
	panelRef,
	contentKey,
	children,
}: {
	theme: Theme;
	anchorRef: React.RefObject<HTMLButtonElement>;
	panelRef: React.RefObject<HTMLDivElement>;
	contentKey: string;
	children: ReactNode;
}) {
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(panelRef, anchorRef, {
		placement: 'above',
		align: 'end',
		gap: 6,
		contentKey,
		clearOf: COMPOSER_CARD,
	});
	return (
		<div
			ref={panelRef}
			role="dialog"
			aria-label="What answers next"
			data-studio-run-panel
			className="fixed z-[100] scrollbar-thin"
			style={{
				left,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{children}
		</div>
	);
}
