/**
 * HeadingPalette - a Cmd+K style jump list over a markdown document's headings.
 *
 * Opened with a bare `#` while reading a markdown preview. Entries stay in
 * document order rather than re-sorting by match score.
 */

import React, { useMemo, useRef, useState } from 'react';
import { Hash } from 'lucide-react';
import type { TocEntry } from './types';
import { headingLevelColor } from './shared/headings';
import {
	fuzzyMatchWithIndices,
	fuzzyMatchWithScore,
	renderFuzzyHighlight,
} from '../../utils/search';
import { useListNavigation } from '../../hooks/keyboard/useListNavigation';
import { isImeComposing } from '../../utils/ime';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';
import { useFocusOnMount } from '../../hooks/utils/useFocusAfterRender';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { SearchPaletteModal } from '../ui/SearchPaletteModal';

interface HeadingPaletteProps {
	theme: any;
	/** Every heading in the document, in the order it appears. */
	entries: TocEntry[];
	/** Jump to a heading. Behavior is the caller's to decide. */
	onJump: (entry: TocEntry, behavior: ScrollBehavior) => void;
	/** Close the palette and hand focus back to the preview. */
	onClose: () => void;
}

/** One heading plus the character positions the query matched. */
interface FilteredHeading {
	entry: TocEntry;
	matchIndices: Set<number>;
}

export const HeadingPalette = React.memo(function HeadingPalette({
	theme,
	entries,
	onJump,
	onClose,
}: HeadingPaletteProps) {
	const [query, setQuery] = useState('');
	const inputRef = useRef<HTMLInputElement>(null);

	useFocusOnMount(inputRef, 0);

	const filtered = useMemo<FilteredHeading[]>(() => {
		if (!query) return entries.map((entry) => ({ entry, matchIndices: new Set<number>() }));
		const results: FilteredHeading[] = [];
		for (const entry of entries) {
			// Score decides membership only; order stays as authored.
			if (!fuzzyMatchWithScore(entry.text, query).matches) continue;
			results.push({
				entry,
				matchIndices: new Set(fuzzyMatchWithIndices(entry.text, query)),
			});
		}
		return results;
	}, [entries, query]);

	const jumpTo = (index: number) => {
		const hit = filtered[index];
		if (!hit) return;
		onJump(hit.entry, 'smooth');
		onClose();
	};

	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: filtered.length,
		onSelect: jumpTo,
		enablePageNavigation: true,
		wrap: true,
	});

	const itemRefs = useScrollIntoView<HTMLButtonElement>(
		true,
		selectedIndex,
		filtered.length,
		'auto'
	);

	const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (isImeComposing(e)) return;
		e.stopPropagation();
		if (e.key === 'Escape') {
			e.preventDefault();
			onClose();
			return;
		}
		if (e.key === 'Enter') {
			if (isImeComposing(e)) return;
			e.preventDefault();
			jumpTo(selectedIndex);
			return;
		}
		if ((e.key === 'Home' || e.key === 'End') && query) return;
		handleKeyDown(e);
	};

	return (
		<SearchPaletteModal
			theme={theme}
			title="Jump to Heading"
			priority={MODAL_PRIORITIES.FUZZY_FILE_SEARCH}
			onClose={onClose}
			portal
			closeOnBackdropClick
			surfaceColor="bgSidebar"
			width={576}
			maxHeight="70vh"
			query={query}
			onQueryChange={(value) => {
				setQuery(value);
				setSelectedIndex(0);
			}}
			onInputKeyDown={onInputKeyDown}
			placeholder="Jump to heading..."
			inputRef={inputRef}
			inputClassName="flex-1 bg-transparent border-none outline-none text-sm"
			inputTestId="heading-palette-input"
			spellCheck={false}
			searchIcon={<Hash className="w-4 h-4 flex-shrink-0" style={{ color: theme.colors.accent }} />}
			headerRight={
				<span className="text-2xs flex-shrink-0" style={{ color: theme.colors.textDim }}>
					{filtered.length} of {entries.length}
				</span>
			}
			paletteFooter={
				<div
					className="px-3 py-1.5 border-t flex items-center gap-3 text-2xs flex-shrink-0"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					<span>Up/Down to move</span>
					<span>Enter to jump</span>
					<span>PgUp/PgDn to skip</span>
				</div>
			}
		>
			{/* Results */}
			<div
				className="overflow-y-auto flex-1 min-h-0 py-1"
				style={{ overscrollBehavior: 'contain' }}
				onWheel={(e) => e.stopPropagation()}
			>
				{filtered.length === 0 ? (
					<div className="px-3 py-6 text-center text-sm" style={{ color: theme.colors.textDim }}>
						No heading matches "{query}"
					</div>
				) : (
					filtered.map(({ entry, matchIndices }, index) => {
						const isSelected = index === selectedIndex;
						return (
							<button
								key={`${entry.slug}-${index}`}
								ref={(el) => {
									itemRefs.current[index] = el;
								}}
								type="button"
								data-testid="heading-palette-row"
								onMouseMove={() => setSelectedIndex(index)}
								onClick={() => jumpTo(index)}
								className="w-full px-3 py-1.5 text-left flex items-baseline gap-2 focus:outline-none"
								style={{
									color: headingLevelColor(theme, entry.level),
									paddingLeft: `${(entry.level - 1) * 12 + 12}px`,
									fontSize:
										entry.level === 1 ? '0.875rem' : entry.level === 2 ? '0.8125rem' : '0.75rem',
									opacity: entry.level > 3 ? 0.85 : 1,
									backgroundColor: isSelected ? `${theme.colors.accent}25` : undefined,
									boxShadow: isSelected ? `inset 2px 0 0 ${theme.colors.accent}` : undefined,
								}}
								title={entry.text}
							>
								<span
									className="text-2xs flex-shrink-0 font-mono"
									style={{ color: theme.colors.textDim }}
								>
									{'#'.repeat(entry.level)}
								</span>
								<span className="truncate">
									{renderFuzzyHighlight(entry.text, matchIndices, {
										match: { fontWeight: 700, color: theme.colors.accent },
										rest: {},
									})}
								</span>
							</button>
						);
					})
				)}
			</div>
		</SearchPaletteModal>
	);
});
