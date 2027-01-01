import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Search } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';
import { isImeComposing } from '../../../utils/ime';
import { studioModelParts } from '../../../utils/modelFamily';
import { DaybreakModelMark, daybreakNameOpacity } from '../../shared/CodexDaybreak';

/** The models an agent offers, under a filter that also takes an ID nobody listed. */
export function ModelChoices({
	theme,
	studio,
	availableModels,
	currentModel,
	defaultNote,
	daybreak,
	onPick,
	onListedChange,
	onKeyboardClose,
	listClassName = 'max-h-60',
}: {
	theme: Theme;
	studio: boolean;
	availableModels: string[];
	currentModel?: string;
	/** Studio: what the "Default" row stands for. */
	defaultNote: string;
	daybreak?: CodexDaybreakControl | null;
	onPick: (model: string) => void;
	/** How many rows the filter leaves, for a menu that has to place itself by its height. */
	onListedChange?: (count: number) => void;
	/** Enter chose a model, or Escape chose none. */
	onKeyboardClose: () => void;
	/** How the list is bounded. A menu with its own height passes `min-h-0` to fill it. */
	listClassName?: string;
}) {
	const [typedModel, setTypedModel] = useState('');
	const [highlightedModelIdx, setHighlightedModelIdx] = useState(-1);
	const modelFilterInputRef = useRef<HTMLInputElement>(null);
	const modelListRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			modelFilterInputRef.current?.focus();
			modelListRef.current
				?.querySelector('[aria-checked="true"]')
				?.scrollIntoView({ block: 'nearest' });
		});
		return () => cancelAnimationFrame(frame);
	}, []);

	const allModelOptions = useMemo(() => {
		return availableModels.includes('') ? availableModels : ['', ...availableModels];
	}, [availableModels]);
	// Disambiguate colliding friendly labels within the same provider (for example
	// `anthropic/claude-haiku-4-5` vs `anthropic/claude-haiku-4-5-20251001`) across
	// the full catalog so labels never change while filtering.
	const duplicateDisplayKeys = useMemo(() => {
		if (!studio) return new Set<string>();
		const counts = new Map<string, number>();
		for (const id of allModelOptions) {
			if (!id) continue;
			const parts = studioModelParts(id);
			const key = `${parts.provider ?? ''}\0${parts.model}`;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const dupes = new Set<string>();
		for (const [key, count] of counts) {
			if (count > 1) dupes.add(key);
		}
		return dupes;
	}, [allModelOptions, studio]);
	const filteredModels = useMemo(() => {
		const q = typedModel.trim().toLowerCase();
		// A saved custom ID belongs in the initial list, not in discovery's
		// implicit substring matches when the user enters a different ID.
		if (!q)
			return currentModel && !allModelOptions.includes(currentModel)
				? [currentModel, ...allModelOptions]
				: allModelOptions;
		return allModelOptions.filter((m) => (m || '(default)').toLowerCase().includes(q));
	}, [allModelOptions, currentModel, typedModel]);
	const MODEL_ROW_CAP = 60;
	const displayedModels = useMemo(() => {
		if (filteredModels.length <= MODEL_ROW_CAP) return filteredModels;
		const head = filteredModels.slice(0, MODEL_ROW_CAP);
		if (currentModel && filteredModels.includes(currentModel) && !head.includes(currentModel)) {
			return [currentModel, ...head.slice(0, MODEL_ROW_CAP - 1)];
		}
		return head;
	}, [filteredModels, currentModel]);

	useLayoutEffect(
		() => onListedChange?.(displayedModels.length),
		[displayedModels.length, onListedChange]
	);

	useEffect(() => {
		setHighlightedModelIdx(-1);
	}, [typedModel]);

	useEffect(() => {
		if (highlightedModelIdx < 0) return;
		const item = modelListRef.current?.querySelector<HTMLElement>(
			`[data-model-option-idx="${highlightedModelIdx}"]`
		);
		item?.scrollIntoView({ block: 'nearest' });
	}, [highlightedModelIdx]);

	return (
		<>
			<div
				data-studio-model-filter={studio || undefined}
				className="border-b px-2.5 py-1.5 flex items-center gap-1.5"
				style={{ borderColor: theme.colors.border }}
			>
				<Search className="w-3 h-3 shrink-0 opacity-50" style={{ color: theme.colors.textDim }} />
				<input
					ref={modelFilterInputRef}
					type="text"
					value={typedModel}
					onChange={(e) => setTypedModel(e.target.value)}
					onKeyDown={(e) => {
						e.stopPropagation();
						if (e.key === 'Escape') {
							onKeyboardClose();
							return;
						}
						if (e.key === 'ArrowDown') {
							if (displayedModels.length === 0) return;
							e.preventDefault();
							setHighlightedModelIdx((prev) => (prev < displayedModels.length - 1 ? prev + 1 : 0));
							return;
						}
						if (e.key === 'ArrowUp') {
							if (displayedModels.length === 0) return;
							e.preventDefault();
							setHighlightedModelIdx((prev) => (prev > 0 ? prev - 1 : displayedModels.length - 1));
							return;
						}
						if (e.key !== 'Enter') return;
						if (isImeComposing(e)) return;
						if (highlightedModelIdx >= 0 && highlightedModelIdx < displayedModels.length) {
							e.preventDefault();
							onPick(displayedModels[highlightedModelIdx]);
							onKeyboardClose();
							return;
						}
						const next = typedModel.trim();
						if (!next) return;
						// If filter narrowed to an exact or single match, pick it; otherwise apply typed ID.
						const target =
							filteredModels.length === 1 && filteredModels[0] !== '' ? filteredModels[0] : next;
						onPick(target);
						onKeyboardClose();
					}}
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
				ref={modelListRef}
				data-studio-model-list={studio || undefined}
				className={`${listClassName} overflow-y-auto scrollbar-thin flex flex-col`}
			>
				{displayedModels.map((model, idx) => {
					const isSelected = model === (currentModel || '');
					const isHighlighted = idx === highlightedModelIdx;
					const parts = studio ? studioModelParts(model) : null;
					const prevParts = studio && idx > 0 ? studioModelParts(displayedModels[idx - 1]) : null;
					const startsProvider =
						Boolean(parts?.provider) && (idx === 0 || prevParts?.provider !== parts?.provider);
					const displayKey = parts ? `${parts.provider ?? ''}\0${parts.model}` : '';
					const bareRaw = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
					const studioModelLabel =
						parts && duplicateDisplayKeys.has(displayKey) ? bareRaw : (parts?.model ?? model);
					return (
						<button
							key={model || '__default__'}
							type="button"
							role="menuitemradio"
							aria-checked={isSelected}
							data-model-option-idx={idx}
							data-highlighted={(studio && isHighlighted) || undefined}
							data-provider-start={startsProvider || undefined}
							onMouseEnter={() => setHighlightedModelIdx(idx)}
							onClick={() => onPick(model)}
							className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
							style={{
								color: isSelected ? theme.colors.accent : theme.colors.textMain,
								backgroundColor:
									isSelected || isHighlighted
										? 'var(--studio-active, var(--bg-hover-wash))'
										: undefined,
							}}
							title={model || '(default)'}
						>
							<span
								data-studio-model-check={studio || undefined}
								className="w-3.5 shrink-0 flex items-center justify-center"
							>
								{isSelected && <Check className="w-3 h-3" aria-hidden="true" />}
							</span>
							{studio && parts?.provider && (
								<span data-studio-model-provider>{parts.provider}</span>
							)}
							<span
								data-studio-model-name={studio || undefined}
								className={
									studio && isSelected
										? 'min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]'
										: 'truncate flex-1'
								}
								style={{ opacity: daybreakNameOpacity(daybreak, model) }}
							>
								{studio ? studioModelLabel : model || '(default)'}
							</span>
							{studio && !model && <span data-studio-default-note>{defaultNote}</span>}
							<DaybreakModelMark theme={theme} control={daybreak} model={model} />
						</button>
					);
				})}
				{filteredModels.length > displayedModels.length && (
					<div className="px-3 py-1.5 text-2xs" style={{ color: theme.colors.textDim }}>
						Showing {displayedModels.length} of {filteredModels.length} models. Type to filter.
					</div>
				)}
				{filteredModels.length === 0 && typedModel.trim() && (
					<button
						type="button"
						onClick={() => onPick(typedModel.trim())}
						className="w-full text-left px-3 py-2 text-xs font-mono hover:bg-[var(--bg-hover-wash)] transition-colors"
						style={{ color: theme.colors.accent }}
					>
						Use custom ID: {typedModel.trim()}
					</button>
				)}
			</div>
		</>
	);
}
