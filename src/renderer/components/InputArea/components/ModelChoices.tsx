import {
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode,
} from 'react';
import { Check, Search } from 'lucide-react';
import type { Theme } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { isAutoModel } from '../../../../shared/autoModel';
import { modelChoiceLabel } from '../../../../shared/autoTurn';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';
import { isImeComposing } from '../../../utils/ime';
import {
	MONOSPACE_CHAR_WIDTH_RATIO,
	rootFontSizePx,
	widestLabelWidth,
} from '../../../utils/labelWidth';
import { studioModelName } from '../../../utils/modelFamily';
import {
	buildModelWheelEntries,
	parseModelWheelEntryId,
	providerWheelEntryId,
	sourceWheelEntryId,
	typedModelTarget,
} from '../../../utils/modelWheelEntries';
import { DaybreakModelMark, daybreakNameOpacity } from '../../shared/CodexDaybreak';
import {
	useModelSourceMenu,
	type ModelSourceMenu,
	type ModelSourceMenuBinding,
} from '../../shared/ModelSourceDetails';
import { StartTruncatedText } from '../../ui/StartTruncatedText';
import { turnPillStyles } from '../../ui/TurnSettingPills';

const MODEL_ROW_CAP = 60;
/** A row beside its name: padding, check mark and gap. */
const ROW_CHROME_REM = 2.875;
/** The longest Daybreak mark after a name ("turns Daybreak off"), with its gap. */
const DAYBREAK_MARK_REM = 7;
/** The menu's borders and the list's thin scrollbar. */
const LIST_CHROME_PX = 12;

interface ModelChoicesProps {
	theme: Theme;
	studio: boolean;
	/** The provider's models. `''` is the agent default; Auto is listed where it is offered. */
	availableModels: string[];
	currentModel?: string;
	/** Studio: what the "Default" row stands for. */
	defaultNote: string;
	/** Tooltip of the Auto row. */
	autoModelTitle?: string;
	daybreak?: CodexDaybreakControl | null;
	/**
	 * The tab's model source, to list every source's models under the provider's. Picking a
	 * provider model while a source is in force runs the tab on its provider again.
	 */
	modelSources?: ModelSourceMenuBinding;
	/** The list fills a menu that sets its own height, instead of capping its own. */
	fill?: boolean;
	/** Run on a provider model. A source model goes to `modelSources` instead. */
	onPick: (model: string) => void;
	/** Any row was picked, for a menu that closes on a choice. */
	onPicked?: () => void;
	/** How many rows the filter leaves, for a menu that has to place itself by its height. */
	onListedChange?: (count: number) => void;
	/**
	 * How wide the menu has to be to show every model name in full, for a menu
	 * that widens for long names. Read from the unfiltered list, so typing in the
	 * filter never changes it.
	 */
	onFullNameWidthChange?: (px: number) => void;
	/** Enter chose a model, or Escape chose none. */
	onKeyboardClose: () => void;
}

/** The models an agent offers, under a filter that also takes an ID nobody listed. */
export function ModelChoices(props: ModelChoicesProps) {
	const [typedModel, setTypedModel] = useState('');
	const list = { ...props, typedModel, onType: setTypedModel };
	return props.modelSources ? (
		<ModelListWithSources {...list} modelSources={props.modelSources} />
	) : (
		<ModelList {...list} />
	);
}

interface ModelListProps extends ModelChoicesProps {
	typedModel: string;
	onType: (text: string) => void;
	/** The source models under the provider's, when the menu lists them. */
	sourceMenu?: ModelSourceMenu & { providerLabel: string };
}

/**
 * {@link ModelList} with the agent's source models. Its own component so the
 * sources are asked for their models only while a menu that lists them is open.
 */
function ModelListWithSources(props: ModelListProps & { modelSources: ModelSourceMenuBinding }) {
	const menu = useModelSourceMenu(props.modelSources, props.typedModel);
	const providerLabel = getAgentDisplayName(props.modelSources.toolType);
	return <ModelList {...props} sourceMenu={{ ...menu, providerLabel }} />;
}

/**
 * The filter, the provider's models, then each source's under its name. The
 * provider's are headed by the provider's name only while a source group follows
 * them, the way the Model field in Edit Agent draws them. The arrow keys and
 * Enter in the filter reach every row, whichever kind it is.
 */
function ModelList({
	theme,
	studio,
	availableModels,
	currentModel,
	defaultNote,
	autoModelTitle,
	daybreak,
	modelSources,
	fill = false,
	onPick,
	onPicked,
	onListedChange,
	onFullNameWidthChange,
	onKeyboardClose,
	typedModel,
	onType,
	sourceMenu,
}: ModelListProps) {
	const filterRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	// Held by id, so a source that answers late never moves the highlight.
	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	const { accent } = turnPillStyles(theme.colors);
	const labelOf = (model: string) =>
		studio ? studioModelName(model) : model ? modelChoiceLabel(model) : '(default)';

	const allModelOptions = useMemo(
		() => (availableModels.includes('') ? availableModels : ['', ...availableModels]),
		[availableModels]
	);
	const filteredModels = useMemo(() => {
		const q = typedModel.trim().toLowerCase();
		// A saved custom ID belongs in the initial list, not in discovery's
		// implicit substring matches when the user enters a different ID.
		if (!q)
			return currentModel && !allModelOptions.includes(currentModel)
				? [currentModel, ...allModelOptions]
				: allModelOptions;
		return allModelOptions.filter((m) =>
			(m ? `${m} ${modelChoiceLabel(m)}` : '(default)').toLowerCase().includes(q)
		);
	}, [allModelOptions, currentModel, typedModel]);
	const displayedModels = useMemo(() => {
		if (filteredModels.length <= MODEL_ROW_CAP) return filteredModels;
		const head = filteredModels.slice(0, MODEL_ROW_CAP);
		if (currentModel && filteredModels.includes(currentModel) && !head.includes(currentModel)) {
			return [currentModel, ...head.slice(0, MODEL_ROW_CAP - 1)];
		}
		return head;
	}, [filteredModels, currentModel]);

	const groups = sourceMenu?.groups ?? [];
	const selectedSpec = sourceMenu?.selectedSpec ?? null;
	const entries = buildModelWheelEntries(displayedModels, groups, labelOf);

	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			filterRef.current?.focus();
			listRef.current?.querySelector('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' });
		});
		return () => cancelAnimationFrame(frame);
	}, []);

	useLayoutEffect(() => onListedChange?.(entries.length), [entries.length, onListedChange]);

	// A source still listing its models would report a width without them, and the
	// menu would shrink and grow again each time it opens.
	const unfiltered = !typedModel.trim() && !sourceMenu?.loading;
	useLayoutEffect(() => {
		if (!onFullNameWidthChange || !unfiltered) return;
		const rem = rootFontSizePx();
		const names = [
			...filteredModels.map(labelOf),
			...groups.flatMap((group) => group.options.map((option) => option.label)),
		];
		onFullNameWidthChange(
			widestLabelWidth(names, {
				// Studio draws names in its own proportional font (`--studio-name`).
				fontSizePx: studio ? Math.max(14, 0.95 * rem) : 0.75 * rem,
				charWidthRatio: studio ? undefined : MONOSPACE_CHAR_WIDTH_RATIO,
				chromePx: (ROW_CHROME_REM + (daybreak ? DAYBREAK_MARK_REM : 0)) * rem + LIST_CHROME_PX,
			})
		);
	});

	useEffect(() => setHighlightedId(null), [typedModel]);

	const pickProviderModel = (model: string) => {
		onPick(model);
		if (modelSources?.value.type === 'source') modelSources.onChange({ type: 'provider' });
		onPicked?.();
	};
	const pick = (id: string) => {
		const target = parseModelWheelEntryId(id);
		if (target.kind === 'model') return pickProviderModel(target.model);
		sourceMenu?.onSelect(target.spec);
		onPicked?.();
	};

	const highlightedIdx = entries.findIndex((entry) => entry.id === highlightedId);
	const moveHighlight = (step: 1 | -1) => {
		if (entries.length === 0) return;
		const from = highlightedIdx === -1 && step === -1 ? 0 : highlightedIdx;
		const next = (from + step + entries.length) % entries.length;
		setHighlightedId(entries[next].id);
		listRef.current
			?.querySelectorAll('[data-model-option]')
			[next]?.scrollIntoView({ block: 'nearest' });
	};

	const onFilterKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		e.stopPropagation();
		if (e.key === 'Escape') {
			onKeyboardClose();
			return;
		}
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			moveHighlight(e.key === 'ArrowDown' ? 1 : -1);
			return;
		}
		if (e.key !== 'Enter' || isImeComposing(e)) return;
		if (highlightedIdx !== -1) {
			e.preventDefault();
			pick(entries[highlightedIdx].id);
			onKeyboardClose();
			return;
		}
		const typed = typedModel.trim();
		if (!typed) return;
		// A source has not listed its models yet, so what was typed may be one of them.
		if (entries.length === 0 && sourceMenu?.loading) return;
		pick(typedModelTarget(typed, entries));
		onKeyboardClose();
	};

	const header = (label: string) => (
		<div
			className="px-3 pt-2 pb-1 text-2xs font-bold uppercase tracking-wide"
			style={{ color: theme.colors.textDim }}
		>
			{label}
		</div>
	);
	const row = (
		id: string,
		label: string,
		chosen: boolean,
		extra: {
			title?: string;
			testId?: string;
			value?: string;
			opacity?: number;
			trailing?: ReactNode;
		} = {}
	) => (
		<button
			key={id}
			type="button"
			role="menuitemradio"
			aria-checked={chosen}
			data-model-option=""
			data-highlighted={id === highlightedId || undefined}
			data-testid={extra.testId}
			data-value={extra.value}
			onMouseEnter={() => setHighlightedId(id)}
			onClick={() => pick(id)}
			className={`w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors ${
				studio && chosen ? '' : 'whitespace-nowrap'
			}`}
			style={
				chosen
					? accent
					: {
							color: theme.colors.textMain,
							backgroundColor:
								id === highlightedId ? 'var(--studio-active, var(--bg-hover-wash))' : undefined,
						}
			}
			title={extra.title ?? label}
		>
			<span className="w-3.5 shrink-0 flex items-center justify-center">
				{chosen && <Check className="w-3 h-3" aria-hidden="true" />}
			</span>
			<span
				className={
					studio && chosen
						? 'min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]'
						: 'truncate flex-1'
				}
				style={{ opacity: extra.opacity }}
			>
				{label}
			</span>
			{extra.trailing}
		</button>
	);

	return (
		<>
			<div
				className="border-b px-2.5 py-1.5 flex items-center gap-1.5"
				style={{ borderColor: theme.colors.border }}
			>
				<Search className="w-3 h-3 shrink-0 opacity-50" style={{ color: theme.colors.textDim }} />
				<input
					ref={filterRef}
					type="text"
					value={typedModel}
					onChange={(e) => onType(e.target.value)}
					onKeyDown={onFilterKeyDown}
					placeholder={
						allModelOptions.length > 15
							? `Filter ${allModelOptions.length} models or type ID...`
							: 'Filter or type a model ID...'
					}
					aria-label="Filter models or enter a custom model ID"
					className="w-full bg-transparent text-xs font-mono outline-none placeholder:opacity-70"
					style={{ color: theme.colors.textMain }}
				/>
			</div>
			<div
				ref={listRef}
				className={`${fill ? 'flex-1 min-h-0' : 'max-h-60'} overflow-y-auto scrollbar-thin flex flex-col`}
			>
				{sourceMenu &&
					groups.length > 0 &&
					displayedModels.length > 0 &&
					header(sourceMenu.providerLabel)}
				{displayedModels.map((model) =>
					row(
						providerWheelEntryId(model),
						labelOf(model),
						model === (currentModel || '') && !selectedSpec,
						{
							title: isAutoModel(model) ? autoModelTitle : model || '(default)',
							opacity: daybreakNameOpacity(daybreak, model),
							trailing: (
								<>
									{studio && !model && <span data-studio-default-note>{defaultNote}</span>}
									<DaybreakModelMark theme={theme} control={daybreak} model={model} />
								</>
							),
						}
					)
				)}
				{filteredModels.length > displayedModels.length && (
					<div className="px-3 py-1.5 text-2xs" style={{ color: theme.colors.textDim }}>
						Showing {displayedModels.length} of {filteredModels.length} models. Type to filter.
					</div>
				)}
				{groups.map((group) => (
					<div key={group.label} data-testid="model-source-group">
						{header(group.label)}
						{group.options.map((option) =>
							row(sourceWheelEntryId(option.value), option.label, option.value === selectedSpec, {
								testId: 'model-source-option',
								value: option.value,
							})
						)}
					</div>
				))}
				{sourceMenu?.loading && (
					<div className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
						Listing model sources...
					</div>
				)}
				{filteredModels.length === 0 && groups.length === 0 && typedModel.trim() && (
					<button
						type="button"
						onClick={() => pickProviderModel(typedModel.trim())}
						className="flex w-full items-center gap-1 whitespace-nowrap text-left px-3 py-2 text-xs font-mono focus-ring-inset hover:shadow-[inset_0_0_0_1px_currentColor]"
						style={accent}
						title={typedModel.trim()}
					>
						Use custom ID: <StartTruncatedText title={null}>{typedModel.trim()}</StartTruncatedText>
					</button>
				)}
			</div>
		</>
	);
}
