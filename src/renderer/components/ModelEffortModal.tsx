/**
 * ModelEffortModal - keyboard-only tuning of an AI tab's model and reasoning
 * effort, drawn as a two-axis console rather than a dialog.
 *
 * The composer pills already expose both knobs, but each takes a click, a read
 * of a dropdown, and another click. This collapses that into one gesture:
 * Up/Down walks the model wheel, Left/Right walks the effort scale, Enter
 * commits both at once, Escape leaves the tab untouched. Nothing is written
 * until Enter, so a wander through the list costs nothing.
 *
 * Both axes are live at the same time - there is no focus to move between them,
 * which is what makes this fast. Everything about the presentation serves that
 * one idea:
 *
 *   - There is no dialog chrome. A titled card with a button row would put a
 *     third thing (the focus ring) on screen and invite tabbing between panes.
 *     The composition floats on a blurred scrim instead, so the only two things
 *     with structure are the two axes.
 *   - The model list is a vertical wheel and the effort list a horizontal
 *     scale, so the direction you press matches the axis you see. Rows are
 *     positioned by transform and keyed by model id, which is what lets the
 *     wheel rotate rather than repaint: a model that stays in view animates to
 *     its new slot.
 *   - Effort is drawn as a level meter because it IS an ordered scale - bars
 *     fill up to the selection. Model is a set with no order, so it gets none.
 *   - There is no shortcut legend. The two axes are self-describing (a vertical
 *     wheel and a horizontal scale), and a caption naming the keys was the only
 *     thing on screen that had to be read rather than seen.
 *
 * Cmd/Ctrl+R (or the icon beside MODEL) re-reads the model list past the
 * cache, for a model installed since the list loaded. It is a chord rather
 * than a bare R because every bare letter is already a type-to-jump, and the
 * app's own Cmd+R (read-only toggle) is blocked while a modal is open.
 *
 * On a Codex account with Daybreak, a switch above the wheel (Space) turns it on
 * or off for this tab, and each model says whether it supports it. Like the two
 * axes it is a draft until Enter. A model without Daybreak turns it off on
 * commit; the switch refuses to go on while such a model is selected.
 *
 * Typing a letter jumps the wheel to the matching model, which is what makes a
 * thirty-model catalog usable without arrowing through it. Repeating the same
 * letter walks every model that starts with it.
 *
 * Pointer-only users (remote desktop, tablet) are served without a button row:
 * clicking the scrim cancels, and double-clicking a model row or an effort stop
 * applies. On a coarse pointer (a phone) there is no double-tap to give - iOS
 * reserves it and the home-screen web app never sees a dblclick - so there the
 * second tap on the row that is ALREADY picked is the apply. All three are the
 * same handlers Escape and Enter run, so the input methods cannot drift.
 *
 * Options and the tab > session > agent-default ladder come from the same hook
 * and resolver the composer pills use, so the two surfaces can't disagree about
 * what this agent offers or what the tab is currently running. Grok discovery
 * follows the selected account and model; unqualified options remain editable
 * as manual values.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Gauge, RefreshCw, Sparkles } from 'lucide-react';
import { isCoarsePointer } from '../utils/touch';
import type { Theme } from '../types';
import type { AgentDiscoveryRequest } from '../../shared/types';
import { FormInput } from './ui/FormInput';
import { isEditingTextTarget } from '../utils/editableTarget';
import { isImeComposing } from '../utils/ime';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import { useFocusOnMount } from '../hooks/utils/useFocusAfterRender';
import {
	useAgentModelEffortOptions,
	modelPickerRows,
	resolveModelEffort,
	shownModelEffort,
} from '../hooks/agent/useAgentModelEffortOptions';
import { getModelFamily } from '../utils/modelFamily';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { readableTextOn } from '../../shared/colorContrast';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { getTabDisplayName } from '../utils/tabHelpers';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { useCodexDaybreak, useDaybreakSwitch } from '../hooks/agent/useCodexDaybreak';
import { pickTabModel } from '../services/codexDaybreak';
import { DaybreakModelMark, DaybreakSwitchRow } from './shared/CodexDaybreak';
import { hasPerModelEffort } from '../../shared/opencodeModelVariant';
import { Keycap } from './ui/Keycap';
import { ShortcutKeys } from './ui/ShortcutKeys';
import { EscCloseButton } from './ui/EscCloseButton';

export interface ModelEffortModalProps {
	theme: Theme;
	/** The AI tab being retuned. Belongs to the active agent. */
	tabId: string;
	onClose: () => void;
}

/** Label for the empty-string option, which means "inherit the agent default". */
const DEFAULT_LABEL = '(default)';

/** Height of one wheel slot. Rows are positioned by multiples of this. */
const ROW_HEIGHT = 38;

/**
 * Slots shown above and below the selection, when the catalog is long enough.
 * Two, not three: the end-fade mask erases whatever sits in the outermost slot
 * of a deeper wheel, so a third ring buys 76px of dead air and nothing visible.
 */
const MAX_WHEEL_RADIUS = 2;

/**
 * How a row is drawn at each distance from the selection. Index is |offset|,
 * so the wheel reads as depth rather than as a list with one row highlighted.
 * The last entry has to survive the end-fade with something still legible -
 * this is the falloff and the mask working together, not independently.
 */
const WHEEL_DEPTH = [
	{ opacity: 1, scale: 1, fontSize: 15, fontWeight: 500 },
	{ opacity: 0.62, scale: 0.94, fontSize: 13, fontWeight: 400 },
	{ opacity: 0.32, scale: 0.88, fontSize: 12, fontWeight: 400 },
];

/** Trackpad delta to absorb before the wheel advances one row. */
const WHEEL_STEP_DELTA = 24;

/**
 * How long a typed prefix stays live before the next letter starts a new
 * search. Long enough to type 'son' without rushing, short enough that a
 * letter pressed after a pause means "jump to that letter" rather than
 * extending whatever was typed a minute ago.
 */
const TYPEAHEAD_RESET_MS = 900;

/**
 * True for a plain printable character - the kind that should jump the wheel
 * rather than reach the app. Modified keys are excluded on purpose: Cmd+W has
 * to keep closing the window, and swallowing it here would trap the user
 * inside the console.
 */
/** Cmd/Ctrl+R: re-read the model list. Shift or Alt makes it some other chord. */
const REFRESH_KEYS = ['Meta', 'r'];
function isRefreshKey(e: React.KeyboardEvent): boolean {
	return (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'r';
}

function isTypeaheadKey(e: React.KeyboardEvent): boolean {
	return e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && e.key !== ' ';
}

/**
 * The text a model is matched against. '' is the inherit-the-default row,
 * which the wheel labels '(default)' - matching it on 'default' means typing
 * 'd' reaches it, while the parentheses stay a display detail.
 */
function typeaheadText(model: string): string {
	return (model || 'default').toLowerCase();
}

/**
 * Index of the first model matching `query`, searching forward from `from`
 * and wrapping.
 *
 * The search starts at `from` rather than at 0 so that repeating a letter
 * walks through every model beginning with it instead of pinning to the first
 * one - which is what makes 'o', 'o' step opus -> opus[1m] on a catalog where
 * several ids share an initial. Falls back to a substring match so a
 * provider-qualified id ('github-copilot/claude-sonnet-4.5') is still
 * reachable by typing the model's own name.
 */
function findTypeaheadMatch(models: string[], query: string, from: number): number {
	if (!query) return -1;
	const count = models.length;
	for (const test of [
		(text: string) => text.startsWith(query),
		(text: string) => text.includes(query),
	]) {
		for (let step = 0; step < count; step++) {
			const index = (from + step) % count;
			if (test(typeaheadText(models[index]))) return index;
		}
	}
	return -1;
}

export function ModelEffortModal({ theme, tabId, onClose }: ModelEffortModalProps) {
	const activeSession = useSessionStore(selectActiveSession);
	const tab = activeSession?.aiTabs.find((t) => t.id === tabId);
	const agentId = activeSession?.toolType;

	const sessionId = activeSession?.id;
	const [picked, setPicked] = useState<{
		sessionId?: string;
		agentId?: string;
		tabId: string;
		model: string | null;
		effort: string | null;
		daybreak: boolean | null;
	}>({ sessionId, agentId, tabId, model: null, effort: null, daybreak: null });
	const sameTarget =
		picked.sessionId === sessionId && picked.agentId === agentId && picked.tabId === tabId;
	const pickedModel = sameTarget ? picked.model : null;
	const pickedEffort = sameTarget ? picked.effort : null;
	const pickedDaybreak = sameTarget ? picked.daybreak : null;
	const updatePicked = useCallback(
		(patch: Partial<Pick<typeof picked, 'model' | 'effort' | 'daybreak'>>) =>
			setPicked({
				sessionId,
				agentId,
				tabId,
				model: pickedModel,
				effort: pickedEffort,
				daybreak: pickedDaybreak,
				...patch,
			}),
		[sessionId, agentId, tabId, pickedModel, pickedEffort, pickedDaybreak]
	);
	const setPickedModel = useCallback((model: string) => updatePicked({ model }), [updatePicked]);
	const setPickedEffort = useCallback((effort: string) => updatePicked({ effort }), [updatePicked]);
	const setPickedDaybreak = useCallback(
		(daybreak: boolean) => updatePicked({ daybreak }),
		[updatePicked]
	);
	const discoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(() => {
		if (!activeSession?.cwd?.trim() || !tab) return undefined;
		const selection = resolveModelEffort(
			{
				customModel: pickedModel ?? tab.customModel,
				customEffort: pickedEffort ?? tab.customEffort,
			},
			activeSession,
			{ defaultModel: '', defaultEffort: '' }
		);
		return {
			kind: 'draft',
			cwd: activeSession.cwd,
			customPath: activeSession.customPath,
			customEnvVars: activeSession.customEnvVars,
			model: selection.model || undefined,
			effort: selection.effort || undefined,
			sessionSshRemoteConfig: activeSession.sessionSshRemoteConfig,
			sshRemoteId: activeSession.sshRemoteId,
		};
	}, [
		activeSession?.id,
		activeSession?.toolType,
		activeSession?.cwd,
		activeSession?.customPath,
		activeSession?.customEnvVars,
		activeSession?.customModel,
		activeSession?.customEffort,
		activeSession?.sessionSshRemoteConfig,
		activeSession?.sshRemoteId,
		tab?.id,
		tab?.customModel,
		tab?.customEffort,
		pickedModel,
		pickedEffort,
	]);
	const {
		models: offeredModels,
		codexAccess,
		efforts,
		defaultModel,
		defaultEffort,
		loaded,
		modelStatus,
		effortStatus,
		refreshModels,
		refreshingModels,
	} = useAgentModelEffortOptions(agentId, discoveryContext, activeSession, {
		// The highlighted model, so the levels follow it before it is applied.
		model: (pickedModel ?? tab?.customModel) || activeSession?.customModel,
		// A level kept from the old model must not follow the user to a new one.
		effort: pickedModel === null ? tab?.customEffort || activeSession?.customEffort : undefined,
	});
	const manualGrokOptions = agentId === 'grok';
	const { model: currentModel, effort: currentEffort } = shownModelEffort(
		agentId,
		resolveModelEffort(tab, activeSession, { defaultModel, defaultEffort })
	);

	const daybreak = useCodexDaybreak(
		codexAccess,
		tab?.cyberAccessProgram ?? activeSession?.cyberAccessProgram,
		activeSession?.cyberAccessProgram,
		activeSession?.customModel || defaultModel
	);
	const models = daybreak?.models ?? offeredModels;

	// '' (inherit the agent default) is always offered as the first choice, the
	// same way the composer pills offer it.
	const modelOptions = useMemo(() => modelPickerRows(models, currentModel), [models, currentModel]);
	const effortOptions = useMemo(() => {
		if (efforts.length === 0) return [];
		return efforts.includes('') ? efforts : ['', ...efforts];
	}, [efforts]);

	// State holds only what the USER picked; until they move, the selection IS
	// the tab's current value. Seeding an index from an effect instead would
	// leave a window right after open where the highlight sits on '(default)'
	// because the option lists hadn't landed yet - and an Enter inside that
	// window would clear the override the user came here to nudge.
	const selectedModel = pickedModel ?? currentModel;
	const selectedEffort = pickedEffort ?? currentEffort;
	const draftDaybreak = useMemo(
		() => daybreak && { ...daybreak, on: pickedDaybreak ?? daybreak.on },
		[daybreak, pickedDaybreak]
	);
	const daybreakSwitch = useDaybreakSwitch(draftDaybreak, selectedModel, setPickedDaybreak);

	// Where the selection sits in each list. -1 (a value the agent no longer
	// offers, or a list that hasn't loaded) falls back to the first row so the
	// highlight is always somewhere visible.
	const modelIndex = Math.max(0, modelOptions.indexOf(selectedModel));
	const effortIndex = Math.max(0, effortOptions.indexOf(selectedEffort));

	const containerRef = useRef<HTMLDivElement>(null);
	useFocusOnMount(containerRef, 0);
	useModalLayer(MODAL_PRIORITIES.MODEL_EFFORT, 'Change model and effort', onClose, {
		containerRef,
	});

	// Type-to-jump. Letters accumulate into a short-lived prefix so 'son' lands
	// on sonnet, while the same letter pressed repeatedly cycles through every
	// model starting with it. The buffer is a ref, not state: it must not
	// re-render the wheel on its own, and the search reads it synchronously in
	// the same keystroke that appended to it.
	const typedRef = useRef('');
	const typedTimerRef = useRef<ReturnType<typeof setTimeout>>();
	useEffect(() => () => clearTimeout(typedTimerRef.current), []);

	const jumpToTyped = useCallback(
		(char: string) => {
			if (modelOptions.length === 0) return;

			const repeated = typedRef.current === char.toLowerCase();
			typedRef.current = repeated ? char.toLowerCase() : typedRef.current + char.toLowerCase();
			clearTimeout(typedTimerRef.current);
			typedTimerRef.current = setTimeout(() => {
				typedRef.current = '';
			}, TYPEAHEAD_RESET_MS);

			// Extending a prefix re-searches from the current row so the match the
			// user is already on can win; repeating one letter starts at the NEXT
			// row so it advances instead of matching the row it is already on.
			const from = repeated ? modelIndex + 1 : modelIndex;
			const match = findTypeaheadMatch(modelOptions, typedRef.current, from);
			if (match >= 0) setPickedModel(modelOptions[match]);
		},
		[modelOptions, modelIndex, setPickedModel]
	);

	const stepModel = useCallback(
		(delta: number) => {
			if (modelOptions.length === 0) return;
			setPickedModel(
				modelOptions[(modelIndex + delta + modelOptions.length) % modelOptions.length]
			);
		},
		[modelOptions, modelIndex, setPickedModel]
	);

	const stepEffort = useCallback(
		(delta: number) => {
			if (effortOptions.length === 0) return;
			setPickedEffort(
				effortOptions[(effortIndex + delta + effortOptions.length) % effortOptions.length]
			);
		},
		[effortOptions, effortIndex, setPickedEffort]
	);

	/**
	 * Commit and close.
	 *
	 * `overrides` exists for the double-click path. A double-click on a row the
	 * wheel is not already on delivers click, click, dblclick, and the dblclick
	 * handler is a closure built before those clicks were applied - so reading
	 * the selection from state would commit whatever was selected BEFORE the
	 * user pointed at the row they wanted. Passing the row's own value makes the
	 * commit independent of that ordering.
	 */
	const handleConfirm = useCallback(
		(overrides?: { model?: string; effort?: string }) => {
			if (!tab) return;
			const model = overrides?.model ?? selectedModel;
			pickTabModel(tabId, model, daybreak, draftDaybreak?.on);
			const { setTabEffort } = useTabStore.getState();
			if (hasPerModelEffort(agentId)) {
				// Write only a level the user picked here and the committed model is
				// known to list ('' clears, which fits any model). Otherwise the saved
				// level stays: turns leave it off while the model does not list it, and
				// it applies again when the user goes back to a model that does.
				const picked = overrides?.effort ?? pickedEffort;
				const listed = loaded && model === selectedModel && effortOptions.includes(picked ?? '');
				if (picked === '' || (picked !== null && listed)) {
					setTabEffort(tabId, picked || undefined);
				}
			} else if (manualGrokOptions || effortOptions.length > 0) {
				setTabEffort(tabId, (overrides?.effort ?? selectedEffort) || undefined);
			}
			onClose();
		},
		[
			agentId,
			tab,
			tabId,
			selectedModel,
			selectedEffort,
			pickedEffort,
			manualGrokOptions,
			effortOptions,
			loaded,
			daybreak,
			draftDaybreak,
			onClose,
		]
	);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (
				isEditingTextTarget(e.target) ||
				e.target instanceof HTMLSelectElement ||
				(manualGrokOptions && e.key !== 'Enter')
			)
				return;
			// Arrows wrap at both ends: on a short effort scale, running off the end
			// and coming back around is faster than reversing direction.
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				if (modelOptions.length === 0) return;
				e.preventDefault();
				stepModel(e.key === 'ArrowDown' ? 1 : -1);
			} else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
				if (effortOptions.length === 0) return;
				e.preventDefault();
				stepEffort(e.key === 'ArrowRight' ? 1 : -1);
			} else if (e.key === 'Enter') {
				if (isImeComposing(e)) {
					e.stopPropagation();
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				handleConfirm();
			} else if (e.key === ' ' && daybreak) {
				e.preventDefault();
				daybreakSwitch.toggle();
			} else if (isRefreshKey(e)) {
				e.preventDefault();
				e.stopPropagation();
				if (!refreshingModels) void refreshModels();
			} else if (isTypeaheadKey(e)) {
				// A printable key with no command modifier is a jump, not a
				// shortcut. Checking the modifiers matters: Cmd+W must still reach
				// the window, and swallowing it here would trap the user.
				e.preventDefault();
				jumpToTyped(e.key);
			}
		},
		[
			manualGrokOptions,
			modelOptions.length,
			effortOptions.length,
			stepModel,
			stepEffort,
			handleConfirm,
			jumpToTyped,
			refreshModels,
			refreshingModels,
			daybreak,
			daybreakSwitch,
		]
	);

	// Trackpad scrolling over the wheel. Deltas are accumulated so a light
	// two-finger flick advances one row instead of spinning through the catalog.
	const scrollAccumulatorRef = useRef(0);
	const handleWheelScroll = useCallback(
		(e: React.WheelEvent) => {
			if (modelOptions.length === 0) return;
			scrollAccumulatorRef.current += e.deltaY;
			while (Math.abs(scrollAccumulatorRef.current) >= WHEEL_STEP_DELTA) {
				const direction = scrollAccumulatorRef.current > 0 ? 1 : -1;
				scrollAccumulatorRef.current -= direction * WHEEL_STEP_DELTA;
				stepModel(direction);
			}
		},
		[modelOptions.length, stepModel]
	);

	// The slots currently on the wheel. The radius is capped at half the catalog
	// so a short list can wrap without the same model appearing in two slots.
	const wheelSlots = useMemo(() => {
		const count = modelOptions.length;
		if (count === 0) return [];
		const radius = Math.max(0, Math.min(MAX_WHEEL_RADIUS, Math.floor((count - 1) / 2)));
		const slots: Array<{ offset: number; model: string }> = [];
		for (let offset = -radius; offset <= radius; offset++) {
			slots.push({
				offset,
				model: modelOptions[(((modelIndex + offset) % count) + count) % count],
			});
		}
		return slots;
	}, [modelOptions, modelIndex]);

	const wheelHeight = wheelSlots.length * ROW_HEIGHT;

	// The effort scale proper. '(default)' is not a point on it - it means "let
	// the agent decide" - so it sits apart and gets no level bar.
	const effortScale = useMemo(() => effortOptions.filter((e) => e !== ''), [effortOptions]);
	const effortScaleIndex = effortScale.indexOf(selectedEffort);
	const hasDefaultEffort = effortOptions.includes('');

	const effortFillText = readableTextOn(theme.colors.bgMain, [theme.colors.warning]);
	const hasModels = modelOptions.length > 1;
	const hasEfforts = effortOptions.length > 0;
	// An empty list before the lookups settle is "not here yet", not "not
	// offered" - claiming the latter early would flash a wrong answer.
	const hasNothingToTune = loaded && !hasModels && !hasEfforts;

	// The caption under the wheel. It names the vendor for a real model id and
	// spells out what '(default)' resolves to, which the row itself can't say.
	const wheelCaption = useMemo(() => {
		if (!selectedModel) {
			return defaultModel ? `Agent default - ${defaultModel}` : 'Agent default';
		}
		// 'Other' is what the matcher returns when it recognizes nothing, so it
		// adds no information - show the current marker alone, or nothing.
		const family = getModelFamily(selectedModel);
		const vendor = family === 'Other' ? '' : family;
		if (selectedModel !== currentModel) return vendor;
		return vendor ? `${vendor} \u00b7 current` : 'current';
	}, [selectedModel, defaultModel, currentModel]);

	const renderWheelRow = ({ offset, model }: { offset: number; model: string }) => {
		const depth = WHEEL_DEPTH[Math.min(Math.abs(offset), WHEEL_DEPTH.length - 1)];
		const isSelected = offset === 0;
		const isCurrent = model === currentModel;
		return (
			<button
				key={model || '__default__'}
				type="button"
				onClick={() => {
					// Touch has no reliable double-tap (iOS reserves it, and the PWA
					// never sees a dblclick), so on a coarse pointer the second tap
					// on the row that is already picked is the apply. Same handler
					// the double-click and Enter run, so the inputs cannot drift.
					if (isSelected && isCoarsePointer()) {
						handleConfirm({ model });
						return;
					}
					setPickedModel(model);
				}}
				onDoubleClick={() => handleConfirm({ model })}
				tabIndex={-1}
				aria-current={isSelected || undefined}
				className="maestro-wheel-row absolute left-0 right-0 top-1/2 flex items-center justify-center gap-2 px-6 font-mono cursor-pointer"
				style={{
					height: ROW_HEIGHT,
					// Positioning by transform (rather than by document flow) is what
					// makes this a wheel: a row that survives a step animates from its
					// old slot to its new one instead of being repainted in place.
					transform: `translateY(calc(-50% + ${offset * ROW_HEIGHT}px)) scale(${depth.scale})`,
					opacity: depth.opacity,
					color: isSelected ? theme.colors.textMain : theme.colors.textDim,
					fontSize: depth.fontSize,
					fontWeight: depth.fontWeight,
					transition:
						'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease, font-size 220ms ease, color 220ms ease',
				}}
			>
				<span className="truncate">{model || DEFAULT_LABEL}</span>
				<DaybreakModelMark theme={theme} control={draftDaybreak} model={model} />
				{isCurrent && !isSelected && (
					<span
						className="w-1 h-1 rounded-full shrink-0"
						style={{ backgroundColor: theme.colors.accent }}
						aria-hidden
					/>
				)}
			</button>
		);
	};

	/**
	 * One stop on the effort axis. `scaleIndex` is its position on the scale, or
	 * undefined for '(default)', which sits off the scale and so carries no
	 * level bar.
	 */
	const renderEffortOption = (effort: string, scaleIndex?: number) => {
		const isSelected = effort === selectedEffort;
		const onScale = scaleIndex !== undefined;
		// Bars ramp with the level and fill up to the selection, so the scale can
		// be read at a glance without reading a single word.
		const barHeight = onScale ? 5 + (scaleIndex / Math.max(1, effortScale.length - 1)) * 13 : 0;
		const barFilled = onScale && effortScaleIndex >= 0 && scaleIndex <= effortScaleIndex;

		return (
			<div key={effort || '__default__'} className="flex flex-col items-stretch gap-2">
				<button
					type="button"
					onClick={() => {
						// Tap-again-to-apply on touch; see the model row above.
						if (isSelected && isCoarsePointer()) {
							handleConfirm({ effort });
							return;
						}
						setPickedEffort(effort);
					}}
					onDoubleClick={() => handleConfirm({ effort })}
					tabIndex={-1}
					aria-current={isSelected || undefined}
					className="maestro-effort-stop px-3 py-1 rounded-full text-xs cursor-pointer whitespace-nowrap"
					style={{
						backgroundColor: isSelected ? theme.colors.warning : `${theme.colors.warning}10`,
						color: isSelected ? effortFillText : theme.colors.textDim,
						border: `1px solid ${isSelected ? theme.colors.warning : `${theme.colors.warning}25`}`,
						transform: isSelected ? 'translateY(-2px)' : 'none',
						boxShadow: isSelected ? `0 0 18px ${theme.colors.warning}59` : 'none',
						transition:
							'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, color 180ms ease, box-shadow 180ms ease',
					}}
				>
					{effort || DEFAULT_LABEL}
				</button>
				<div className="h-[18px] flex items-end justify-center" aria-hidden>
					{onScale && (
						<span
							className="w-[62%] rounded-t-[2px]"
							style={{
								height: barHeight,
								backgroundColor: barFilled ? theme.colors.warning : `${theme.colors.warning}1f`,
								transition: 'background-color 180ms ease, height 180ms ease',
							}}
						/>
					)}
				</div>
			</div>
		);
	};

	return createPortal(
		<div
			className="fixed inset-0 z-[1000] flex items-center justify-center maestro-console-scrim"
			style={{ backgroundColor: 'rgba(0, 0, 0, 0.62)' }}
			onMouseDown={onClose}
			data-testid="model-effort-modal"
		>
			<div
				ref={containerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Change model and effort"
				tabIndex={-1}
				onKeyDown={handleKeyDown}
				onMouseDown={(e) => e.stopPropagation()}
				data-testid="model-effort-surface"
				className="maestro-console-enter relative flex flex-col items-center gap-7 outline-none select-none px-10"
				style={{ width: 'min(560px, 92vw)' }}
			>
				{/* A soft wash behind the composition so it lifts off the scrim
				    without needing a card to sit in. */}
				<div
					aria-hidden
					className="absolute pointer-events-none"
					style={{
						inset: '-14% -6%',
						background: `radial-gradient(60% 46% at 50% 44%, ${theme.colors.accent}1f, transparent 70%)`,
					}}
				/>

				{/* What's being retuned */}
				<div
					className="relative w-full flex items-center justify-center gap-2 text-2xs uppercase tracking-[0.18em] min-w-0 px-12"
					style={{ color: theme.colors.textDim }}
				>
					<span className="truncate">
						{tab ? getTabDisplayName(tab, activeSession?.agentSessionId) : 'Tab'}
					</span>
					{agentId && (
						<>
							<span className="opacity-60">&middot;</span>
							<span className="shrink-0">{getAgentDisplayName(agentId)}</span>
						</>
					)}
					<div
						className="absolute right-0 top-1/2 -translate-y-1/2"
						onMouseDown={(e) => e.preventDefault()}
						// Enter and Space on Close press Close. The console's own keys would
						// apply the selection instead.
						onKeyDown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
						}}
					>
						<EscCloseButton theme={theme} onClose={onClose} label="Close (Esc)" />
					</div>
				</div>

				{manualGrokOptions ? (
					<div className="relative w-full flex flex-col gap-4">
						{(['model', 'effort'] as const).map((key) => {
							const status = key === 'model' ? modelStatus : effortStatus;
							const options = key === 'model' ? models : efforts;
							const label = key === 'model' ? 'Model' : 'Effort';
							const setValue = key === 'model' ? setPickedModel : setPickedEffort;
							return (
								<FormInput
									key={key}
									theme={theme}
									label={label}
									value={key === 'model' ? selectedModel : selectedEffort}
									onChange={setValue}
									onSubmit={handleConfirm}
									onKeyDown={(e) => {
										if (e.key === 'Enter' && isImeComposing(e)) {
											e.stopPropagation();
										}
									}}
									placeholder={DEFAULT_LABEL}
									helperText={
										status === 'discovered'
											? undefined
											: status === 'configured-fallback'
												? `Only the configured ${key} is known. Keep or enter ${key === 'model' ? 'a model' : 'an effort'} manually.`
												: `${label} discovery unavailable. Keep or enter ${key === 'model' ? 'a model' : 'an effort'} manually.`
									}
									addon={
										status === 'discovered' && options.length > 0 ? (
											<select
												aria-label={`Suggested ${key} values`}
												value=""
												onChange={(e) => setValue(e.target.value)}
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textMain,
												}}
											>
												<option value="" disabled>
													Suggestions
												</option>
												{options.filter(Boolean).map((value) => (
													<option key={value} value={value}>
														{value}
													</option>
												))}
											</select>
										) : undefined
									}
								/>
							);
						})}
						<button
							type="button"
							onClick={() => handleConfirm()}
							className="self-end px-3 py-1 rounded text-xs"
							style={{
								backgroundColor: theme.colors.accent,
								color: readableTextOn(theme.colors.accent, [
									theme.colors.textMain,
									theme.colors.bgMain,
								]),
							}}
						>
							Apply
						</button>
					</div>
				) : hasNothingToTune ? (
					<div className="relative text-xs py-10" style={{ color: theme.colors.textDim }}>
						This agent exposes no model or effort options.
					</div>
				) : !loaded && !hasModels && !hasEfforts ? (
					<div className="relative text-xs py-10" style={{ color: theme.colors.textDim }}>
						Loading options...
					</div>
				) : (
					<>
						{/* Model - the vertical axis */}
						{hasModels && (
							<div className="relative w-full flex flex-col items-center gap-2">
								<div
									className="flex items-center gap-1.5 text-2xs uppercase tracking-[0.18em]"
									style={{ color: theme.colors.textDim }}
								>
									<Sparkles className="w-3 h-3" style={{ color: theme.colors.accent }} />
									<span>Model</span>
									<button
										type="button"
										onClick={() => void refreshModels()}
										// Keep focus on the console: it owns the arrow keys, and
										// a focused button would put a ring on screen and take
										// Space for itself.
										onMouseDown={(e) => e.preventDefault()}
										tabIndex={-1}
										disabled={refreshingModels}
										className="ml-1 flex items-center gap-1 rounded px-1 py-0.5 normal-case tracking-normal transition-opacity opacity-70 hover:opacity-100 disabled:cursor-default"
										style={{
											color: theme.colors.accent,
											backgroundColor: `${theme.colors.accent}14`,
											border: `1px solid ${theme.colors.accent}40`,
										}}
										title={`Re-read the model list (${formatShortcutKeys(REFRESH_KEYS)})`}
										aria-label="Refresh model list"
										aria-busy={refreshingModels}
										data-testid="model-effort-refresh"
									>
										<RefreshCw className={`w-3 h-3 ${refreshingModels ? 'animate-spin' : ''}`} />
										<span>Refresh</span>
										<span data-shortcut-hint="">
											<ShortcutKeys theme={theme} keys={REFRESH_KEYS} size="sm" />
										</span>
									</button>
								</div>

								{draftDaybreak && (
									// Keep focus on the console, as Refresh does.
									<div className="w-64" onMouseDown={(e) => e.preventDefault()}>
										<DaybreakSwitchRow
											theme={theme}
											on={draftDaybreak.on}
											onToggle={daybreakSwitch.toggle}
											refusal={daybreakSwitch.refusal}
											hint={
												<span data-shortcut-hint="">
													<Keycap theme={theme} size="sm">
														Space
													</Keycap>
												</span>
											}
										/>
									</div>
								)}

								<div
									className="relative w-full"
									style={{
										height: wheelHeight,
										// Fading the ends is what sells the wheel as continuous:
										// rows leave by dissolving rather than by being clipped.
										maskImage:
											'linear-gradient(to bottom, transparent 0%, black 20%, black 80%, transparent 100%)',
										WebkitMaskImage:
											'linear-gradient(to bottom, transparent 0%, black 20%, black 80%, transparent 100%)',
									}}
									onWheel={handleWheelScroll}
								>
									{/* The gate the selected row sits in. Drawn behind the rows,
									    fixed at the centre - the wheel moves, this does not. */}
									<div
										aria-hidden
										className="absolute left-0 right-0 top-1/2 -translate-y-1/2 pointer-events-none"
										style={{ height: ROW_HEIGHT }}
									>
										<div
											className="absolute rounded-full"
											style={{
												inset: '0 12%',
												backgroundColor: theme.colors.accent,
												filter: 'blur(26px)',
												opacity: 0.3,
											}}
										/>
										<div
											className="absolute inset-0 rounded-lg"
											style={{
												background: `linear-gradient(90deg, ${theme.colors.accent}00, ${theme.colors.accent}22 22%, ${theme.colors.accent}22 78%, ${theme.colors.accent}00)`,
												borderTop: `1px solid ${theme.colors.accent}40`,
												borderBottom: `1px solid ${theme.colors.accent}40`,
											}}
										/>
										<span
											className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-4 rounded-full"
											style={{ backgroundColor: theme.colors.accent }}
										/>
										<span
											className="absolute right-0 top-1/2 -translate-y-1/2 w-[2px] h-4 rounded-full"
											style={{ backgroundColor: theme.colors.accent }}
										/>
									</div>

									{wheelSlots.map(renderWheelRow)}
								</div>

								{/* Fixed height so the composition doesn't shift as the
								    caption changes length between models. */}
								<div
									className="h-4 text-2xs uppercase tracking-[0.14em] truncate max-w-full"
									style={{ color: theme.colors.textDim }}
								>
									{wheelCaption}
								</div>
							</div>
						)}

						{/* Effort - the horizontal axis, drawn as the scale it is */}
						{hasEfforts && (
							<div className="relative w-full flex flex-col items-center gap-2.5">
								<div
									className="flex items-center gap-1.5 text-2xs uppercase tracking-[0.18em]"
									style={{ color: theme.colors.textDim }}
								>
									<Gauge className="w-3 h-3" style={{ color: theme.colors.warning }} />
									<span>Effort</span>
								</div>

								{/* items-start, not items-end: '(default)' has no level bar, and
								    aligning on the bar baseline would drop its pill below the
								    rest of the row. Every option pads to the same total height
								    instead, so the pills share a line and the bars share a floor.

								    w-max, not w-full: the scale reads as a scale only while it is
								    one line, and a provider with seven stops is wider than the
								    wheel's column - so the row sizes to its content and breaks
								    out of that column rather than folding 'max' and 'ultra' onto
								    a second row. It stays exactly as wide as the pills, so the
								    scrim either side of it still closes the modal, and the 92vw
								    cap is what lets wrapping come back on a window too narrow to
								    hold the line at all. */}
								<div className="flex items-start justify-center gap-1.5 flex-wrap w-max max-w-[92vw]">
									{hasDefaultEffort && (
										<>
											{renderEffortOption('')}
											<span
												aria-hidden
												className="self-center w-px h-5 mx-1 shrink-0"
												style={{ backgroundColor: theme.colors.border }}
											/>
										</>
									)}
									{effortScale.map((effort, index) => renderEffortOption(effort, index))}
								</div>
							</div>
						)}
					</>
				)}
			</div>
		</div>,
		document.body
	);
}
