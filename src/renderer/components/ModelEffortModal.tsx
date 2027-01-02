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
 * The wheel lists the provider's models, then every model a Local Models
 * source serves (Ollama, LM Studio, the Maestro server), the same rows the
 * composer's model menu lists under the provider's. Picking a source model
 * runs the tab on that source; picking a provider model runs it on its
 * provider again. A row's source is named in the caption under the wheel, and
 * typing a source's name ('olla') jumps to its models.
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
import { useAutoModelChoice } from '../hooks/agent/useAutoModelChoice';
import { isAutoModel } from '../../shared/autoModel';
import { autoModelAxesNote, modelChoiceLabel, withAutoModelOption } from '../../shared/autoTurn';
import { getModelFamily } from '../utils/modelFamily';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { readableTextOn } from '../../shared/colorContrast';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { getTabDisplayName } from '../utils/tabHelpers';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { projectTabProvider } from '../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { useTabModelSourceBinding } from '../hooks/agent/useTabModelSourceBinding';
import {
	useModelSourceMenu,
	type ModelSourceMenu,
	type ModelSourceMenuBinding,
} from './shared/ModelSourceDetails';
import {
	buildModelWheelEntries,
	findModelWheelTypeahead,
	parseModelWheelEntryId,
	providerWheelEntryId,
	sourceWheelEntryId,
	type ModelWheelEntry,
} from '../utils/modelWheelEntries';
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

/** The tab's model sources, while it can run on one: the binding and what it lists. */
interface ConsoleSources {
	binding: ModelSourceMenuBinding;
	menu: ModelSourceMenu;
}

const NO_SOURCE_GROUPS: ModelSourceMenu['groups'] = [];

function providerRowLabel(model: string): string {
	return model ? modelChoiceLabel(model) : DEFAULT_LABEL;
}

export function ModelEffortModal(props: ModelEffortModalProps) {
	const activeSession = useSessionStore(selectActiveSession);
	const tab = activeSession?.aiTabs.find((t) => t.id === props.tabId);
	const agent = activeSession ? projectTabProvider(activeSession, tab).agent : undefined;
	const sourceBinding = useTabModelSourceBinding(agent, {
		session: activeSession ?? undefined,
		tabId: tab?.id,
	});
	return sourceBinding ? (
		<ModelEffortConsoleWithSources {...props} binding={sourceBinding} />
	) : (
		<ModelEffortConsole {...props} />
	);
}

/**
 * The console with the tab's source models on its wheel. Its own component so
 * the sources are asked for their models only for a tab that can run on one.
 */
function ModelEffortConsoleWithSources({
	binding,
	...props
}: ModelEffortModalProps & { binding: ModelSourceMenuBinding }) {
	const menu = useModelSourceMenu(binding, '');
	return <ModelEffortConsole {...props} sources={{ binding, menu }} />;
}

function ModelEffortConsole({
	theme,
	tabId,
	onClose,
	sources,
}: ModelEffortModalProps & { sources?: ConsoleSources }) {
	const activeSession = useSessionStore(selectActiveSession);
	const tab = activeSession?.aiTabs.find((t) => t.id === tabId);
	const provider = activeSession ? projectTabProvider(activeSession, tab) : undefined;
	const agentId = provider?.agent.toolType;

	const sshRemoteId = getSessionSshRemoteId(activeSession);
	// What the user picked belongs to one agent, tab, provider and host. A pick
	// made for another target (the tab switched provider, the agent moved) is
	// dropped rather than committed somewhere it was never chosen.
	const selectionKey = JSON.stringify([activeSession?.id, tabId, agentId, sshRemoteId]);
	// The model pick is a wheel row id, so a provider model and a source model
	// with the same name stay two different picks.
	const [picks, setPicks] = useState<{
		key: string;
		entryId?: string;
		effort?: string;
		daybreak?: boolean;
	}>({ key: selectionKey });
	const pickedEntryId = picks.key === selectionKey ? picks.entryId : undefined;
	const pickedTarget =
		pickedEntryId === undefined ? undefined : parseModelWheelEntryId(pickedEntryId);
	const pickedModel = pickedTarget?.kind === 'model' ? pickedTarget.model : undefined;
	const pickedEffort = picks.key === selectionKey ? picks.effort : undefined;
	const pickedDaybreak = picks.key === selectionKey ? picks.daybreak : undefined;
	const setPickedEntry = useCallback(
		(entryId: string) =>
			setPicks((prev) => ({
				...(prev.key === selectionKey ? prev : {}),
				key: selectionKey,
				entryId,
			})),
		[selectionKey]
	);
	const setPickedModel = useCallback(
		(model: string) => setPickedEntry(providerWheelEntryId(model)),
		[setPickedEntry]
	);
	const setPickedEffort = useCallback(
		(effort: string) =>
			setPicks((prev) => ({
				...(prev.key === selectionKey ? prev : {}),
				key: selectionKey,
				effort,
			})),
		[selectionKey]
	);
	const setPickedDaybreak = useCallback(
		(daybreak: boolean) =>
			setPicks((prev) => ({
				...(prev.key === selectionKey ? prev : {}),
				key: selectionKey,
				daybreak,
			})),
		[selectionKey]
	);
	const nativeAgent = provider?.agent;
	const nativeTab = provider?.tab;
	// Grok discovers models for the selected draft (its tab provider's context).
	const discoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(() => {
		if (!nativeAgent?.cwd?.trim() || !nativeTab) return undefined;
		const selection = resolveModelEffort(
			{
				customModel: pickedModel ?? nativeTab.customModel,
				customEffort: pickedEffort ?? nativeTab.customEffort,
			},
			nativeAgent,
			{ defaultModel: '', defaultEffort: '' }
		);
		return {
			kind: 'draft',
			cwd: nativeAgent.cwd,
			customPath: nativeAgent.customPath,
			customEnvVars: nativeAgent.customEnvVars,
			model: selection.model || undefined,
			effort: selection.effort || undefined,
			sessionSshRemoteConfig: nativeAgent.sessionSshRemoteConfig,
			sshRemoteId: nativeAgent.sshRemoteId,
		};
		// Field-level deps: a streaming flush replaces the agent object.
	}, [
		nativeAgent?.id,
		nativeAgent?.toolType,
		nativeAgent?.cwd,
		nativeAgent?.customPath,
		nativeAgent?.customEnvVars,
		nativeAgent?.customModel,
		nativeAgent?.customEffort,
		nativeAgent?.sessionSshRemoteConfig,
		nativeAgent?.sshRemoteId,
		nativeTab?.id,
		nativeTab?.customModel,
		nativeTab?.customEffort,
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
	} = useAgentModelEffortOptions(agentId, sshRemoteId, discoveryContext, activeSession, {
		// The highlighted model, so the levels follow it before it is applied.
		model: (pickedModel ?? nativeTab?.customModel) || nativeAgent?.customModel,
		// A level kept from the old model must not follow the user to a new one.
		effort:
			pickedModel === undefined ? nativeTab?.customEffort || nativeAgent?.customEffort : undefined,
	});
	const manualGrokOptions = agentId === 'grok';
	const { model: currentModel, effort: currentEffort } = shownModelEffort(
		agentId,
		resolveModelEffort(provider?.tab, provider?.agent, { defaultModel, defaultEffort })
	);

	const daybreak = useCodexDaybreak(
		codexAccess,
		nativeTab?.cyberAccessProgram ?? nativeAgent?.cyberAccessProgram,
		nativeAgent?.cyberAccessProgram,
		nativeAgent?.customModel || defaultModel
	);
	const models = daybreak?.models ?? offeredModels;

	// '' (inherit the agent default) is always offered as the first choice, the
	// same way the composer pills offer it. Auto follows it, for an agent it can
	// act on.
	const autoModel = useAutoModelChoice(provider?.agent);
	const modelOptions = useMemo(
		() => withAutoModelOption(modelPickerRows(models, currentModel), autoModel),
		[models, currentModel, autoModel]
	);
	const effortOptions = useMemo(() => {
		if (efforts.length === 0) return [];
		return efforts.includes('') ? efforts : ['', ...efforts];
	}, [efforts]);

	// State holds only what the USER picked; until they move, the selection IS
	// the tab's current value. Seeding an index from an effect instead would
	// leave a window right after open where the highlight sits on '(default)'
	// because the option lists hadn't landed yet - and an Enter inside that
	// window would clear the override the user came here to nudge.
	// The source models follow the provider's. The source in force is always
	// among them, listed or not (`modelSourceGroups`), so a tab on a source opens
	// with its row picked before any source has answered.
	const sourceGroups = sources?.menu.groups ?? NO_SOURCE_GROUPS;
	const currentSpec = sources?.menu.selectedSpec ?? null;
	const wheelEntries = useMemo(
		() => buildModelWheelEntries(modelOptions, sourceGroups, providerRowLabel),
		[modelOptions, sourceGroups]
	);
	const currentEntryId =
		currentSpec !== null ? sourceWheelEntryId(currentSpec) : providerWheelEntryId(currentModel);
	const selectedEntryId = pickedEntryId ?? currentEntryId;
	const selectedEntry = wheelEntries.find((entry) => entry.id === selectedEntryId);
	const selectedTarget = useMemo(() => parseModelWheelEntryId(selectedEntryId), [selectedEntryId]);
	// The provider model the selection names (the Grok form edits it as text).
	const selectedModel = selectedTarget.kind === 'model' ? selectedTarget.model : currentModel;
	const selectedEffort = pickedEffort ?? currentEffort;
	// A source model runs outside the Codex account, so Daybreak has no say in it.
	const daybreakApplies = selectedTarget.kind === 'model';
	const draftDaybreak = useMemo(
		() => (daybreakApplies ? daybreak && { ...daybreak, on: pickedDaybreak ?? daybreak.on } : null),
		[daybreak, daybreakApplies, pickedDaybreak]
	);
	const daybreakSwitch = useDaybreakSwitch(draftDaybreak, selectedModel, setPickedDaybreak);

	// Where the selection sits in each list. -1 (a value the agent no longer
	// offers, or a list that hasn't loaded) falls back to the first row so the
	// highlight is always somewhere visible.
	const modelIndex = Math.max(
		0,
		wheelEntries.findIndex((entry) => entry.id === selectedEntryId)
	);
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
			if (wheelEntries.length === 0) return;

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
			const match = findModelWheelTypeahead(wheelEntries, typedRef.current, from);
			if (match >= 0) setPickedEntry(wheelEntries[match].id);
		},
		[wheelEntries, modelIndex, setPickedEntry]
	);

	const stepModel = useCallback(
		(delta: number) => {
			if (wheelEntries.length === 0) return;
			setPickedEntry(
				wheelEntries[(modelIndex + delta + wheelEntries.length) % wheelEntries.length].id
			);
		},
		[wheelEntries, modelIndex, setPickedEntry]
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
	 *
	 * A source row runs the tab on that source and leaves its named model alone,
	 * as the composer's menu does. A provider row runs the tab on its provider
	 * again, so a source left in force cannot hide the model just picked.
	 */
	const handleConfirm = useCallback(
		(overrides?: { entryId?: string; effort?: string }) => {
			if (!tab) return;
			const target = overrides?.entryId
				? parseModelWheelEntryId(overrides.entryId)
				: selectedTarget;
			if (target.kind === 'source') {
				if (target.spec !== currentSpec) sources?.menu.onSelect(target.spec);
			} else {
				pickTabModel(tabId, target.model, daybreak, draftDaybreak?.on);
				if (currentSpec !== null) sources?.binding.onChange({ type: 'provider' });
			}
			const { setTabEffort } = useTabStore.getState();
			if (hasPerModelEffort(agentId)) {
				// Write only a level the user picked here and the committed model is
				// known to list ('' clears, which fits any model). Otherwise the saved
				// level stays: turns leave it off while the model does not list it, and
				// it applies again when the user goes back to a model that does.
				const picked = overrides?.effort ?? pickedEffort;
				const listed =
					loaded &&
					target.kind === 'model' &&
					target.model === selectedModel &&
					effortOptions.includes(picked ?? '');
				if (picked === '' || (picked !== undefined && listed)) {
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
			selectedTarget,
			currentSpec,
			sources,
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
				if (wheelEntries.length === 0) return;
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
			wheelEntries.length,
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
			if (wheelEntries.length === 0) return;
			scrollAccumulatorRef.current += e.deltaY;
			while (Math.abs(scrollAccumulatorRef.current) >= WHEEL_STEP_DELTA) {
				const direction = scrollAccumulatorRef.current > 0 ? 1 : -1;
				scrollAccumulatorRef.current -= direction * WHEEL_STEP_DELTA;
				stepModel(direction);
			}
		},
		[wheelEntries.length, stepModel]
	);

	// The slots currently on the wheel. The radius is capped at half the catalog
	// so a short list can wrap without the same model appearing in two slots.
	const wheelSlots = useMemo(() => {
		const count = wheelEntries.length;
		if (count === 0) return [];
		const radius = Math.max(0, Math.min(MAX_WHEEL_RADIUS, Math.floor((count - 1) / 2)));
		const slots: Array<{ offset: number; entry: ModelWheelEntry }> = [];
		for (let offset = -radius; offset <= radius; offset++) {
			slots.push({
				offset,
				entry: wheelEntries[(((modelIndex + offset) % count) + count) % count],
			});
		}
		return slots;
	}, [wheelEntries, modelIndex]);

	const wheelHeight = wheelSlots.length * ROW_HEIGHT;

	// The effort scale proper. '(default)' is not a point on it - it means "let
	// the agent decide" - so it sits apart and gets no level bar.
	const effortScale = useMemo(() => effortOptions.filter((e) => e !== ''), [effortOptions]);
	const effortScaleIndex = effortScale.indexOf(selectedEffort);
	const hasDefaultEffort = effortOptions.includes('');

	const effortFillText = readableTextOn(theme.colors.bgMain, [theme.colors.warning]);
	const hasModels = wheelEntries.length > 1;
	const hasEfforts = effortOptions.length > 0;
	// An empty list before the lookups settle is "not here yet", not "not
	// offered" - claiming the latter early would flash a wrong answer.
	const hasNothingToTune = loaded && !hasModels && !hasEfforts;

	// The caption under the wheel. It names the vendor for a real model id and
	// spells out what '(default)' resolves to, which the row itself can't say.
	const wheelCaption = useMemo(() => {
		// A source model: name the source it runs on.
		if (selectedTarget.kind === 'source') {
			const source = selectedEntry?.sourceLabel ?? '';
			if (selectedTarget.spec !== currentSpec) return source;
			return source ? `${source} \u00b7 current` : 'current';
		}
		if (!selectedModel) {
			return defaultModel ? `Agent default - ${modelChoiceLabel(defaultModel)}` : 'Agent default';
		}
		// Auto is not a vendor's model: say which axes it acts on. Which router
		// decides is the caption's tooltip, since the line is one row high.
		if (isAutoModel(selectedModel)) return autoModel ? autoModelAxesNote(autoModel.support) : '';
		// 'Other' is what the matcher returns when it recognizes nothing, so it
		// adds no information - show the current marker alone, or nothing.
		const family = getModelFamily(selectedModel);
		const vendor = family === 'Other' ? '' : family;
		if (selectedEntryId !== currentEntryId) return vendor;
		return vendor ? `${vendor} \u00b7 current` : 'current';
	}, [
		selectedTarget,
		selectedEntry,
		selectedEntryId,
		currentEntryId,
		currentSpec,
		selectedModel,
		defaultModel,
		autoModel,
	]);

	const renderWheelRow = ({ offset, entry }: { offset: number; entry: ModelWheelEntry }) => {
		const depth = WHEEL_DEPTH[Math.min(Math.abs(offset), WHEEL_DEPTH.length - 1)];
		const isSelected = offset === 0;
		const isCurrent = entry.id === currentEntryId;
		// Daybreak marks the provider's own models; a source model has no program.
		const target = parseModelWheelEntryId(entry.id);
		const providerModel = target.kind === 'model' ? target.model : null;
		return (
			<button
				key={entry.id}
				type="button"
				onClick={() => {
					// Touch has no reliable double-tap (iOS reserves it, and the PWA
					// never sees a dblclick), so on a coarse pointer the second tap
					// on the row that is already picked is the apply. Same handler
					// the double-click and Enter run, so the inputs cannot drift.
					if (isSelected && isCoarsePointer()) {
						handleConfirm({ entryId: entry.id });
						return;
					}
					setPickedEntry(entry.id);
				}}
				onDoubleClick={() => handleConfirm({ entryId: entry.id })}
				title={entry.sourceLabel ? `${entry.label} \u00b7 ${entry.sourceLabel}` : undefined}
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
				<span className="truncate">{entry.label}</span>
				{providerModel !== null && (
					<DaybreakModelMark theme={theme} control={draftDaybreak} model={providerModel} />
				)}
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
				) : !loaded && !models.some(Boolean) && !hasEfforts ? (
					// Judged on the provider's own list, not `hasModels`: Auto is in
					// `modelOptions` before the lookups settle, and a wheel of
					// '(default)' and Auto alone would open on the wrong row.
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
									title={
										selectedTarget.kind === 'model' && isAutoModel(selectedModel)
											? autoModel?.title
											: undefined
									}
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
