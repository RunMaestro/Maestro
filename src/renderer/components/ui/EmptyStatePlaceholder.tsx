/**
 * EmptyStatePlaceholder - Generic "No X" placeholder
 *
 * Displays a centered icon + title + optional description. Used wherever a list
 * or pane has nothing to show (no results, no selection, no data yet).
 *
 * Distinct from the top-level `EmptyStateView` which is the full welcome screen.
 *
 * Usage:
 * ```tsx
 * <EmptyStatePlaceholder
 *   theme={theme}
 *   icon={<List className="w-12 h-12" />}
 *   title="No sessions match your search"
 * />
 *
 * <EmptyStatePlaceholder
 *   theme={theme}
 *   icon={<Search className="w-10 h-10" />}
 *   title="No matches"
 *   description="Try adjusting your filters."
 *   action={<button onClick={reset}>Clear filters</button>}
 * />
 *
 * <EmptyStatePlaceholder
 *   theme={theme}
 *   art={cuePatron}
 *   title="Waiting for your cue"
 *   titleTone="heading"
 *   description="Build event-driven automations by connecting triggers to agents"
 *   action={<button onClick={create}>Create your first pipeline</button>}
 * />
 * ```
 *
 * `art` puts one painting where the icon would go. It is decoration, so it is
 * drawn only while the surface is empty (the caller renders the placeholder
 * only then), carries an empty alt, loads lazily, and the `.empty-state-art`
 * rule in index.css caps its height and drops it in a short window, so the
 * action below it never falls out of view.
 */

import type { CSSProperties, ReactNode } from 'react';
import type { Theme } from '../../types';

/** How tall a painting may draw: `md` in a pane or modal, `sm` in a sidebar list. */
export type EmptyStateArtSize = 'sm' | 'md';

const ART_HEIGHT: Record<EmptyStateArtSize, number> = { sm: 112, md: 200 };

export interface EmptyStateArtProps {
	/** Painting URL (an imported asset). */
	src: string;
	size?: EmptyStateArtSize;
	className?: string;
}

/**
 * A decorative empty-state painting. Exported for empty states whose layout
 * the placeholder cannot carry (a feature list, a two-button row); everything
 * else passes `art` to `EmptyStatePlaceholder`.
 */
export function EmptyStateArt({ src, size = 'md', className = '' }: EmptyStateArtProps) {
	return (
		<img
			src={src}
			alt=""
			aria-hidden="true"
			loading="lazy"
			decoding="async"
			draggable={false}
			data-empty-state-art
			className={`empty-state-art select-none ${className}`.trim()}
			style={{ '--empty-state-art-height': `${ART_HEIGHT[size]}px` } as CSSProperties}
		/>
	);
}

export interface EmptyStatePlaceholderProps {
	/** Theme object for styling */
	theme: Theme;
	/** Optional icon element (caller sets size). Rendered with reduced opacity. */
	icon?: ReactNode;
	/** Optional painting drawn in place of the icon (see `EmptyStateArt`). */
	art?: string;
	/** Painting size; `md` by default. */
	artSize?: EmptyStateArtSize;
	/** Primary message */
	title: string;
	/** `dim` (default) for a quiet "No X" line, `heading` for a welcoming headline. */
	titleTone?: 'dim' | 'heading';
	/** Secondary message / extra context */
	description?: ReactNode;
	/** Optional action element (e.g. a button) rendered below the description */
	action?: ReactNode;
	/** Vertical padding tailwind utility. Defaults to 'py-12' */
	verticalPadding?: string;
	/** Horizontal padding tailwind utility. Defaults to 'px-4' */
	horizontalPadding?: string;
	/** Additional class names for the outer container */
	className?: string;
}

export function EmptyStatePlaceholder({
	theme,
	icon,
	art,
	artSize = 'md',
	title,
	titleTone = 'dim',
	description,
	action,
	verticalPadding = 'py-12',
	horizontalPadding = 'px-4',
	className = '',
}: EmptyStatePlaceholderProps) {
	return (
		<div
			className={`flex flex-col items-center justify-center ${verticalPadding} ${horizontalPadding} ${className}`.trim()}
		>
			{art ? (
				<EmptyStateArt src={art} size={artSize} className="mb-4" />
			) : (
				icon && (
					<div className="mb-4 opacity-30" style={{ color: theme.colors.textDim }}>
						{icon}
					</div>
				)
			)}
			{titleTone === 'heading' ? (
				<h3
					className="text-base font-semibold text-center"
					style={{ color: theme.colors.textMain }}
				>
					{title}
				</h3>
			) : (
				<p className="text-sm text-center" style={{ color: theme.colors.textDim }}>
					{title}
				</p>
			)}
			{description && (
				<div className="text-xs text-center mt-2 max-w-md" style={{ color: theme.colors.textDim }}>
					{description}
				</div>
			)}
			{action && <div className="mt-4">{action}</div>}
		</div>
	);
}

export default EmptyStatePlaceholder;
