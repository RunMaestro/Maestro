/**
 * FilterableSelect - a dropdown that picks one option from a list the user can
 * narrow by typing.
 *
 * The trigger is a compact pill (`prefix` + the chosen label + a chevron). A
 * click opens a menu portaled to `document.body` (so a small or clipped host,
 * such as a floating card, cannot cut it off) with a {@link FilterInput} on top
 * that takes focus at once. Typing narrows the options by fuzzy match, best
 * score first, with the matched characters emphasized. ArrowUp / ArrowDown
 * walk the list, Enter or a click picks, Escape clears the filter and then
 * closes, Tab closes. Closing from the keyboard or a pick hands focus back to
 * the trigger (or to `focusOnClose`); a click elsewhere leaves it where the
 * click put it.
 *
 * Escape is handled here, not through the layer stack, so the control works on
 * surfaces that must not register a layer (Design Mode's pick card: a layer
 * there makes the browser tab inactive and unmounts the card). Inside a modal
 * that IS registered with the layer stack, the stack sees Escape first at
 * capture and would close the modal: pass `layerPriority` (above the modal's)
 * there. The open menu then registers its own layer, so Escape closes only the
 * menu, and it stacks above the modal (whose z-index is 9999).
 *
 * Every key the menu handles is stopped at the menu, so a host's own handlers
 * (Enter to submit, Escape to close a card) never see it.
 *
 * Usage:
 * ```tsx
 * <FilterableSelect
 *   theme={theme}
 *   options={tabs.map((t) => ({ value: t.id, label: t.name }))}
 *   value={tabId}
 *   onChange={setTabId}
 *   prefix="To"
 *   ariaLabel="Tab that takes the pick"
 * />
 * ```
 *
 * {@link FilterableMultiSelect} is the same menu for picking any number of
 * options: a pick toggles its row and the menu stays open for the next one.
 * It shows no chosen labels itself; the host draws them (as pills).
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import type { Theme } from '../../types';
import { CheckboxMark } from './Checkbox';
import { FilterInput } from './FilterInput';
import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import { useListNavigation } from '../../hooks/keyboard/useListNavigation';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { isImeComposing } from '../../utils/ime';
import {
	fuzzyMatchWithIndices,
	fuzzyMatchWithScore,
	renderFuzzyHighlight,
} from '../../utils/search';

export interface FilterableSelectOption {
	value: string;
	label: string;
	/** Dim text after the label (a state, a role). Shown, not searched. */
	hint?: string;
}

export interface FilterableSelectProps {
	theme: Theme;
	options: FilterableSelectOption[];
	/** The chosen option's value; null (or a value no option has) shows `emptyLabel`. */
	value: string | null;
	onChange: (value: string) => void;
	/** Dim text before the chosen label on the trigger, as in "To: Main". */
	prefix?: string;
	/** Trigger text when nothing is chosen. */
	emptyLabel?: string;
	filterPlaceholder?: string;
	/** Accessible name of the trigger and the menu. */
	ariaLabel: string;
	/** Tooltip on the trigger. */
	title?: string;
	disabled?: boolean;
	/** Which side of the trigger the menu opens on. Default `below`. */
	placement?: 'below' | 'above';
	/**
	 * Where focus goes when the menu closes from the keyboard or a pick. Default
	 * the trigger. A form whose next step is typing (a note box) hands it back
	 * there, so Enter after a pick submits rather than reopening the menu.
	 */
	focusOnClose?: () => void;
	/** Test id of the trigger; the menu gets `${testId}-menu`, each row `${testId}-option`. */
	testId?: string;
	/**
	 * Inside a layered modal only: the layer priority the open menu registers at
	 * (above the modal's), so Escape closes the menu rather than the modal.
	 */
	layerPriority?: number;
}

interface Match {
	option: FilterableSelectOption;
	indices: Set<number>;
}

/** The options `query` keeps, best fuzzy score first; all of them, in order, for no query. */
function matchOptions(options: FilterableSelectOption[], query: string): Match[] {
	const trimmed = query.trim();
	if (!trimmed) return options.map((option) => ({ option, indices: new Set<number>() }));
	return options
		.map((option) => ({ option, ...fuzzyMatchWithScore(option.label, trimmed) }))
		.filter((scored) => scored.matches)
		.sort((a, b) => b.score - a.score)
		.map(({ option }) => ({
			option,
			indices: new Set(fuzzyMatchWithIndices(option.label, trimmed)),
		}));
}

export function FilterableSelect({
	theme,
	options,
	value,
	onChange,
	prefix,
	emptyLabel = 'None',
	filterPlaceholder = 'Filter...',
	ariaLabel,
	title,
	disabled = false,
	placement = 'below',
	focusOnClose,
	testId,
	layerPriority,
}: FilterableSelectProps) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const selected = options.find((option) => option.value === value) ?? null;

	// A close from the keyboard or a pick hands focus back to the trigger. A
	// click elsewhere does not: focus belongs to whatever was clicked.
	const close = useCallback(() => {
		setOpen(false);
		if (focusOnClose) focusOnClose();
		else triggerRef.current?.focus({ preventScroll: true });
	}, [focusOnClose]);
	const dismiss = useCallback(() => setOpen(false), []);

	const selectedValues = useMemo(() => (value === null ? [] : [value]), [value]);

	const pick = useCallback(
		(next: string) => {
			if (next !== value) onChange(next);
			close();
		},
		[value, onChange, close]
	);

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((was) => !was)}
				disabled={disabled}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={selected ? `${ariaLabel}: ${selected.label}` : ariaLabel}
				title={title}
				className="min-w-0 max-w-full inline-flex items-center gap-1 px-2 py-1 rounded text-xs border transition-colors disabled:opacity-50"
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				data-testid={testId}
			>
				{prefix ? (
					<span className="shrink-0" style={{ color: theme.colors.textDim }}>
						{prefix}:
					</span>
				) : null}
				<span className="truncate">{selected ? selected.label : emptyLabel}</span>
				<ChevronDown className="w-3 h-3 shrink-0" style={{ color: theme.colors.textDim }} />
			</button>
			{open ? (
				<FilterableSelectMenu
					theme={theme}
					options={options}
					selectedValues={selectedValues}
					anchorRef={triggerRef}
					placement={placement}
					filterPlaceholder={filterPlaceholder}
					ariaLabel={ariaLabel}
					testId={testId}
					layerPriority={layerPriority}
					onPick={pick}
					onClose={close}
					onDismiss={dismiss}
				/>
			) : null}
		</>
	);
}

export interface FilterableMultiSelectProps {
	theme: Theme;
	options: FilterableSelectOption[];
	/** The chosen options' values. */
	values: readonly string[];
	/** The whole new selection, in the order picked. */
	onChange: (values: string[]) => void;
	/** Trigger content (an icon and a word). */
	children: React.ReactNode;
	filterPlaceholder?: string;
	/** Accessible name of the trigger and the menu. */
	ariaLabel: string;
	title?: string;
	/** Which trigger edge the menu lines up with. `end` suits a trigger at the right of its row. */
	align?: 'start' | 'end';
	/** Trigger look; the host owns it so the button matches its row. */
	className?: string;
	style?: React.CSSProperties;
	testId?: string;
	/** See {@link FilterableSelectProps.layerPriority}. */
	layerPriority?: number;
}

export function FilterableMultiSelect({
	theme,
	options,
	values,
	onChange,
	children,
	filterPlaceholder = 'Filter...',
	ariaLabel,
	title,
	align = 'start',
	className,
	style,
	testId,
	layerPriority,
}: FilterableMultiSelectProps) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const close = useCallback(() => {
		setOpen(false);
		triggerRef.current?.focus({ preventScroll: true });
	}, []);
	const dismiss = useCallback(() => setOpen(false), []);

	const toggle = useCallback(
		(picked: string) =>
			onChange(values.includes(picked) ? values.filter((v) => v !== picked) : [...values, picked]),
		[values, onChange]
	);

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((was) => !was)}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={values.length > 0 ? `${ariaLabel}: ${values.length} selected` : ariaLabel}
				title={title}
				className={className}
				style={style}
				data-testid={testId}
			>
				{children}
			</button>
			{open ? (
				<FilterableSelectMenu
					theme={theme}
					options={options}
					selectedValues={values}
					multiple
					anchorRef={triggerRef}
					placement="below"
					align={align}
					filterPlaceholder={filterPlaceholder}
					ariaLabel={ariaLabel}
					testId={testId}
					layerPriority={layerPriority}
					onPick={toggle}
					onClose={close}
					onDismiss={dismiss}
				/>
			) : null}
		</>
	);
}

interface FilterableSelectMenuProps {
	theme: Theme;
	options: FilterableSelectOption[];
	selectedValues: readonly string[];
	/** Any number of rows may be on: rows draw a check box instead of a tick. */
	multiple?: boolean;
	anchorRef: React.RefObject<HTMLButtonElement | null>;
	placement: 'below' | 'above';
	align?: 'start' | 'end';
	filterPlaceholder: string;
	ariaLabel: string;
	testId?: string;
	layerPriority?: number;
	onPick: (value: string) => void;
	/** Close from the keyboard (Escape, Tab): focus goes back to the trigger. */
	onClose: () => void;
	/** Close on a click elsewhere: focus stays where the click put it. */
	onDismiss: () => void;
}

function FilterableSelectMenu({
	theme,
	options,
	selectedValues,
	multiple = false,
	anchorRef,
	placement,
	align,
	filterPlaceholder,
	ariaLabel,
	testId,
	layerPriority,
	onPick,
	onClose,
	onDismiss,
}: FilterableSelectMenuProps) {
	const menuRef = useRef<HTMLDivElement>(null);
	const inLayeredModal = layerPriority !== undefined;
	useModalLayer(layerPriority ?? 0, ariaLabel, onClose, {
		enabled: inLayeredModal,
		focusTrap: 'none',
	});
	const [query, setQuery] = useState('');
	const matches = useMemo(() => matchOptions(options, query), [options, query]);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		placement,
		align,
		// A pick in the multi-select can move the trigger (the host adds a pill).
		contentKey: `${matches.length}:${selectedValues.length}`,
	});
	useClickOutside<HTMLElement>([menuRef, anchorRef], onDismiss, true, {
		delay: true,
		eventType: 'click',
	});

	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: matches.length,
		onSelect: (index) => onPick(matches[index].option.value),
		initialIndex: Math.max(
			0,
			options.findIndex((option) => selectedValues.includes(option.value))
		),
		wrap: true,
	});
	const rowRefs = useScrollIntoView<HTMLButtonElement>(true, selectedIndex, matches.length, 'auto');

	const onFilterChange = (next: string) => {
		setQuery(next);
		// A new filter puts the best match under the cursor.
		setSelectedIndex(0);
	};

	// FilterInput clears a non-empty filter on Escape itself; an empty one
	// passes the key here.
	const onFilterKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
		// An IME owns its keys while composing: Enter confirms a candidate and
		// Escape cancels it, so neither may pick, close, or move the highlight,
		// and neither may bubble out of the portal to a host card.
		if (isImeComposing(event)) {
			event.stopPropagation();
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}
		if (event.key === 'Tab') {
			// The menu sits at the end of the document, so Tab from here would
			// leave the host's controls; it closes back onto the trigger instead.
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}
		if (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
			event.stopPropagation();
		}
		handleKeyDown(event);
	};

	return createPortal(
		<div
			ref={menuRef}
			className="fixed z-[100] rounded flex flex-col select-none p-1 gap-1"
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
				width: '18rem',
				// Above a Modal (z-index 9999), below toasts.
				...(inLayeredModal ? { zIndex: 10000 } : null),
				...elevatedSurfaceStyle(theme),
			}}
			// Clicks in the menu stay in the menu: a host underneath (a card that
			// stops its own clicks, a layer that picks on press) never sees them.
			onMouseDown={(event) => event.stopPropagation()}
			onClick={(event) => event.stopPropagation()}
			data-testid={testId ? `${testId}-menu` : undefined}
		>
			<FilterInput
				theme={theme}
				value={query}
				onChange={onFilterChange}
				onKeyDown={onFilterKeyDown}
				placeholder={filterPlaceholder}
				resultLabel={query.trim() ? `${matches.length} of ${options.length}` : undefined}
				width="100%"
				autoFocus
			/>
			<div
				role="listbox"
				aria-label={ariaLabel}
				aria-multiselectable={multiple || undefined}
				className="overflow-y-auto overscroll-contain scrollbar-thin flex flex-col"
			>
				{matches.length === 0 ? (
					<div className="px-2 py-1.5 text-xs" style={{ color: theme.colors.textDim }}>
						No matches
					</div>
				) : (
					matches.map(({ option, indices }, index) => {
						const isCurrent = selectedValues.includes(option.value);
						const isHighlighted = index === selectedIndex;
						return (
							<button
								key={option.value}
								ref={(el) => {
									rowRefs.current[index] = el;
								}}
								type="button"
								role="option"
								aria-selected={isCurrent}
								tabIndex={-1}
								onMouseEnter={() => setSelectedIndex(index)}
								// The menu outlives a multi-select pick: keep typing and arrows in the filter.
								onMouseDown={multiple ? (event) => event.preventDefault() : undefined}
								onClick={() => onPick(option.value)}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-xs outline-none"
								style={{
									backgroundColor: isHighlighted ? `${theme.colors.textMain}12` : undefined,
									color: theme.colors.textMain,
								}}
								data-testid={testId ? `${testId}-option` : undefined}
							>
								{multiple ? (
									<CheckboxMark theme={theme} checked={isCurrent} size="sm" />
								) : (
									<Check
										className="w-3 h-3 shrink-0"
										style={{ color: theme.colors.accent, opacity: isCurrent ? 1 : 0 }}
									/>
								)}
								<span className="truncate flex-1">
									{renderFuzzyHighlight(option.label, indices)}
								</span>
								{option.hint ? (
									<span className="shrink-0" style={{ color: theme.colors.textDim }}>
										{option.hint}
									</span>
								) : null}
							</button>
						);
					})
				)}
			</div>
		</div>,
		document.body
	);
}
