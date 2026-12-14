/**
 * SegmentedControl - a horizontal row of mutually exclusive options rendered as
 * one joined pill bar (the "Sort by: [Name][Created][Queries]" control).
 *
 * Distinct from `RadioGroup`, which renders the same semantics as stacked list
 * rows for settings panes. This is the compact toolbar form: it belongs above a
 * grid or chart where the options are short words and vertical space is scarce.
 *
 * Usage:
 * ```tsx
 * <SegmentedControl
 *   value={sortMode}
 *   onChange={setSortMode}
 *   options={[{ value: 'name', label: 'Name' }, { value: 'queries', label: 'Queries' }]}
 *   theme={theme}
 *   ariaLabel="Sort agents"
 *   testId="agent-overview-sort"
 * />
 * ```
 */

import { useCallback, type ReactNode } from 'react';
import { revealActiveProps, useRevealActiveItem } from '../../hooks/ui/useRevealActiveItem';
import type { Theme } from '../../types';

export interface SegmentedOption<T extends string> {
	value: T;
	label: string;
	/**
	 * Abbreviated label for a cramped bar. Both forms render: the short one is
	 * `hidden` by default, and the host's container query swaps them by targeting
	 * `.segmented-label-full` / `.segmented-label-short`. The control does not
	 * decide when space is short, because only the host knows what else shares
	 * its row.
	 */
	shortLabel?: string;
	/** Tooltip text. Useful when the label is abbreviated to fit the bar. */
	title?: string;
	/** Drawn before the label (or alone, with `iconOnly`). Size and color are the caller's. */
	icon?: ReactNode;
	/**
	 * Shown dimmed and not choosable, for an option that exists but does not
	 * apply right now (say why in `title`). Arrow keys step over it.
	 */
	disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
	value: T;
	onChange: (value: T) => void;
	options: ReadonlyArray<SegmentedOption<T>>;
	theme: Theme;
	/** Accessible label for the group. */
	ariaLabel: string;
	/** Test id for the container. Each segment gets `${testId}-${option.value}`. */
	testId?: string;
	/**
	 * Draw each option's icon and no text, for a bar that has to stay narrow. The
	 * label still names the segment to assistive tech and is its tooltip unless
	 * the option sets a `title`. Every option needs an `icon` then.
	 */
	iconOnly?: boolean;
}

export function SegmentedControl<T extends string>({
	value,
	onChange,
	options,
	theme,
	ariaLabel,
	testId,
	iconOnly = false,
}: SegmentedControlProps<T>) {
	// Arrow keys move between segments, matching how a native radio group
	// behaves - the bar is one tab stop, not one per option.
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
			const index = options.findIndex((o) => o.value === value);
			if (index === -1) return;
			e.preventDefault();
			const delta = e.key === 'ArrowRight' ? 1 : -1;
			for (let step = 1; step < options.length; step++) {
				const next = options[(index + delta * step + options.length * step) % options.length];
				if (next.disabled) continue;
				onChange(next.value);
				return;
			}
		},
		[options, value, onChange]
	);

	// A bar that scrolls has to keep the chosen segment in view, or the active
	// option can be one the user cannot see.
	const revealRef = useRevealActiveItem<HTMLDivElement>(value);

	return (
		<div
			ref={revealRef}
			// Scrolls sideways when the row cannot hold every segment, rather
			// than clipping. `overflow-hidden` is what rounds the corners, and it
			// used to mean a bar wider than its row simply lost its last options:
			// invisible AND unclickable, with no scrollbar to hint they were
			// there. On a phone the five-way sort bar lost two of them.
			// `overflow-y-hidden` is required beside it - `overflow-x: auto`
			// alone computes `overflow-y` to `auto` and adds a vertical bar.
			className="flex min-w-0 max-w-full rounded border overflow-x-auto overflow-y-hidden no-scrollbar"
			style={{ borderColor: theme.colors.border }}
			role="radiogroup"
			aria-label={ariaLabel}
			data-testid={testId}
			onKeyDown={handleKeyDown}
		>
			{options.map((opt, i) => {
				const isActive = value === opt.value;
				return (
					<button
						key={opt.value}
						type="button"
						{...revealActiveProps(isActive)}
						onClick={() => onChange(opt.value)}
						disabled={opt.disabled}
						className={`shrink-0 px-2 py-1 text-xs transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed${
							opt.icon ? ' inline-flex items-center gap-1.5' : ''
						}`}
						style={{
							backgroundColor: isActive ? `${theme.colors.accent}20` : 'transparent',
							color: isActive ? theme.colors.accent : theme.colors.textDim,
							borderLeft: i === 0 ? undefined : `1px solid ${theme.colors.border}`,
						}}
						role="radio"
						aria-checked={isActive}
						aria-pressed={isActive}
						title={opt.title ?? (iconOnly ? opt.label : undefined)}
						aria-label={iconOnly ? opt.label : undefined}
						tabIndex={isActive ? 0 : -1}
						data-testid={testId ? `${testId}-${opt.value}` : undefined}
					>
						{opt.icon}
						{iconOnly ? null : opt.shortLabel ? (
							<>
								<span className="segmented-label-full">{opt.label}</span>
								<span className="segmented-label-short hidden">{opt.shortLabel}</span>
							</>
						) : (
							opt.label
						)}
					</button>
				);
			})}
		</div>
	);
}

export default SegmentedControl;
