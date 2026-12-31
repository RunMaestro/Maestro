/**
 * SqliteObjectRail - the table-list rail beside the SQLite viewer's content.
 *
 * Lists every table, view, index, and trigger in the database, grouped by kind
 * in that order, one line per object. Each b-tree (table or index) carries its
 * on-disk size, with a short bar relative to the largest one, and each table
 * its row count, in fixed-width columns so a section reads as a table: the
 * rail answers "which table is this database actually made of" before
 * anything is opened. A tag every object of a section carries (every table
 * STRICT) is said once in the section header; a row badges only its own. Counts and sizes arrive after the names (see
 * src/main/sqlite/sqlite-objects.ts): a row still waiting shows a placeholder,
 * never a zero.
 *
 * Objects SQLite or a virtual-table module made for itself (sqlite_sequence,
 * autoindexes, FTS shadow tables) are hidden behind a toggle, because they are
 * noise to most readers and essential to the few debugging storage.
 *
 * The right edge drags to resize the rail (double-click resets it); the width
 * is remembered across files and restarts.
 *
 * The rail is a listbox: Up/Down (and Home/End) move the selection, and the
 * selection is what the content pane shows.
 */

import { useMemo, useRef, type KeyboardEvent } from 'react';
import { AlertTriangle, Eye, ListTree, Table2, Zap, type LucideIcon } from 'lucide-react';

import type {
	SqliteObjectKind,
	SqliteObjectList,
	SqliteObjectStats,
	SqliteObjectSummary,
} from '../../../shared/sqlite/types';
import {
	SQLITE_OBJECT_KIND_LABELS,
	formatSqliteRowCount,
	groupSqliteObjects,
	sqliteObjectTags,
	sqliteSharedObjectTags,
} from '../../../shared/sqlite/objects';
import { formatCount, formatSize } from '../../../shared/formatters';
import { usePersistedPanelWidth } from '../../hooks/ui/usePersistedPanelWidth';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import type { Theme } from '../../types';
import { HeaderActionButton } from '../ui/HeaderActionButton';
import { MiniBadge } from '../ui/MiniBadge';
import { PanelResizeHandle } from '../ui/PanelResizeHandle';
import { SkeletonBox } from '../ui/SkeletonBox';

const RAIL_WIDTH_KEY = 'sqlite-object-rail-width';
const RAIL_BOUNDS = { defaultWidth: 280, minWidth: 200, maxWidth: 720 } as const;

/**
 * Fixed widths of the size bar, size, and row count columns. The text columns
 * are in rem so they grow with the interface font and never overlap.
 */
const SIZE_BAR_WIDTH = 22;
const SIZE_WIDTH = '4rem';
const COUNT_WIDTH = '3.75rem';

const KIND_ICONS: Record<SqliteObjectKind, LucideIcon> = {
	table: Table2,
	view: Eye,
	index: ListTree,
	trigger: Zap,
};

interface SqliteObjectRailProps {
	list: SqliteObjectList;
	/** Measurements so far, by object name. Missing means still pending. */
	stats: ReadonlyMap<string, SqliteObjectStats>;
	selectedName: string | null;
	onSelect: (name: string) => void;
	showInternal: boolean;
	onToggleInternal: () => void;
	theme: Theme;
}

/** Whether an object will ever get a measurement worth waiting for. */
function isMeasured(object: SqliteObjectSummary): boolean {
	return object.countable || object.hasStorage;
}

export function SqliteObjectRail({
	list,
	stats,
	selectedName,
	onSelect,
	showInternal,
	onToggleInternal,
	theme,
}: SqliteObjectRailProps) {
	const railStore = usePersistedPanelWidth(RAIL_WIDTH_KEY, RAIL_BOUNDS);
	const railResize = useResizablePanel({
		width: railStore.width,
		minWidth: RAIL_BOUNDS.minWidth,
		maxWidth: RAIL_BOUNDS.maxWidth,
		setWidth: railStore.setWidth,
		side: 'left',
	});
	const rowRefs = useRef(new Map<string, HTMLButtonElement>());
	const groups = useMemo(
		() => groupSqliteObjects(list.objects, showInternal),
		[list.objects, showInternal]
	);
	const ordered = useMemo(() => groups.flatMap((group) => group.objects), [groups]);
	const internalCount = useMemo(
		() => list.objects.filter((object) => object.internal).length,
		[list.objects]
	);

	// Bars are relative to the largest b-tree on show, so the rail ranks
	// objects by what they cost rather than making the reader compare numbers.
	const largestBytes = useMemo(() => {
		let largest = 1;
		for (const object of ordered) {
			const bytes = stats.get(object.name)?.sizeBytes ?? 0;
			if (bytes > largest) largest = bytes;
		}
		return largest;
	}, [ordered, stats]);

	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (ordered.length === 0) return;
		const current = ordered.findIndex((object) => object.name === selectedName);
		let next: number;
		switch (event.key) {
			case 'ArrowDown':
				next = current < 0 ? 0 : Math.min(ordered.length - 1, current + 1);
				break;
			case 'ArrowUp':
				next = current < 0 ? 0 : Math.max(0, current - 1);
				break;
			case 'Home':
				next = 0;
				break;
			case 'End':
				next = ordered.length - 1;
				break;
			default:
				return;
		}
		event.preventDefault();
		const name = ordered[next].name;
		onSelect(name);
		rowRefs.current.get(name)?.focus();
	};

	return (
		<div
			ref={railResize.panelRef}
			className="relative h-full shrink-0 select-none"
			style={{
				width: railStore.width,
				// A width picked in a wide window must leave the content pane room
				// in a narrow one or a tile.
				maxWidth: '60%',
				borderRight: `1px solid ${theme.colors.border}`,
				backgroundColor: theme.colors.bgSidebar,
			}}
			data-testid="sqlite-object-rail"
		>
			<PanelResizeHandle
				theme={theme}
				edge="right"
				outside
				isResizing={railResize.isResizing}
				onResizeStart={railResize.onResizeStart}
				onReset={railStore.reset}
				label="Resize object list"
				testId="sqlite-object-rail-resize"
			/>
			<div className="h-full overflow-y-auto">
				<div role="listbox" aria-label="Database objects" onKeyDown={handleKeyDown}>
					{groups.map((group) => {
						const Icon = KIND_ICONS[group.kind];
						const sharedTags = sqliteSharedObjectTags(group.objects);
						// Columns are per section, so every row of it lines up: a section
						// with nothing to size or count gives that room to the names.
						const showSize =
							list.sizesAvailable && group.objects.some((object) => object.hasStorage);
						const showCount = group.objects.some((object) => object.countable);
						return (
							<div key={group.kind} data-testid={`sqlite-rail-section-${group.kind}`}>
								<div
									className="px-3 py-1.5 sticky top-0 z-10 flex items-center gap-2"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderBottom: `1px solid ${theme.colors.border}`,
									}}
								>
									<Icon className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
									<span className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
										{SQLITE_OBJECT_KIND_LABELS[group.kind]}
									</span>
									<span
										className="text-xs-plus tabular-nums"
										style={{ color: theme.colors.textDim }}
									>
										{group.objects.length}
									</span>
									{sharedTags.length > 0 && (
										<span
											className="flex items-center gap-1 min-w-0"
											title={`All ${SQLITE_OBJECT_KIND_LABELS[group.kind].toLowerCase()} here are ${sharedTags.join(' and ')}`}
											data-testid={`sqlite-rail-shared-tags-${group.kind}`}
										>
											{sharedTags.map((tag) => (
												<MiniBadge key={tag} label={tag} theme={theme} />
											))}
										</span>
									)}
								</div>

								{group.objects.length === 0 && (
									<div className="px-3 py-1.5 text-xs-plus" style={{ color: theme.colors.textDim }}>
										None
									</div>
								)}

								{group.objects.map((object) => {
									const measured = stats.get(object.name);
									const pending = isMeasured(object) && !measured;
									const rowCount = formatSqliteRowCount(measured);
									const sizeBytes = measured?.sizeBytes ?? null;
									const selected = object.name === selectedName;
									const owner =
										object.kind === 'index' || object.kind === 'trigger'
											? `on ${object.tableName}`
											: null;
									// The section header already says what every row shares.
									const tags = sqliteObjectTags(object).filter((tag) => !sharedTags.includes(tag));
									const tagLabels = object.internal ? [...tags, 'internal'] : tags;
									return (
										<button
											key={object.name}
											ref={(element) => {
												if (element) rowRefs.current.set(object.name, element);
												else rowRefs.current.delete(object.name);
											}}
											type="button"
											role="option"
											aria-selected={selected}
											tabIndex={
												selected || (selectedName === null && object === ordered[0]) ? 0 : -1
											}
											onClick={() => onSelect(object.name)}
											className="w-full text-left px-3 py-1 flex items-center gap-1.5 min-w-0 outline-none focus-visible:ring-1"
											style={{
												backgroundColor: selected ? `${theme.colors.accent}22` : 'transparent',
												borderBottom: `1px solid ${theme.colors.border}40`,
												opacity: object.internal ? 0.7 : 1,
											}}
											data-testid={`sqlite-rail-object-${object.name}`}
										>
											<span className="flex-1 min-w-0 flex items-center gap-1.5 overflow-hidden">
												<span
													className="text-xs font-mono truncate shrink-0 max-w-full"
													style={{
														color: selected ? theme.colors.accentText : theme.colors.textMain,
													}}
													// The tags ride along: a long name can leave their
													// own tooltip no room to be hovered.
													title={
														tagLabels.length > 0
															? `${object.name} (${tagLabels.join(', ')})`
															: object.name
													}
												>
													{object.name}
												</span>
												{owner && (
													<span
														className="text-2xs truncate min-w-0 shrink-[2]"
														style={{ color: theme.colors.textDim }}
														title={owner}
													>
														{owner}
													</span>
												)}
												{tagLabels.length > 0 && (
													// One badge-line tall with wrapping on: a badge that does
													// not fit drops whole instead of squeezing the name.
													<span
														className="flex-1 min-w-0 h-4 flex flex-wrap items-center gap-1 overflow-hidden before:h-4 before:content-['']"
														title={tagLabels.join(', ')}
													>
														{tags.map((tag) => (
															<MiniBadge key={tag} label={tag} theme={theme} />
														))}
														{object.internal && (
															<MiniBadge
																label="internal"
																theme={theme}
																color={theme.colors.textDim}
															/>
														)}
													</span>
												)}
											</span>
											{measured?.error && (
												<span
													className="shrink-0"
													title={measured.error}
													data-testid={`sqlite-rail-error-${object.name}`}
												>
													<AlertTriangle
														className="w-3.5 h-3.5"
														style={{ color: theme.colors.warning }}
														aria-label={measured.error}
													/>
												</span>
											)}
											{showSize && (
												<>
													<span
														className="shrink-0 h-1 rounded"
														style={{
															width: SIZE_BAR_WIDTH,
															backgroundColor: object.hasStorage
																? theme.colors.border
																: 'transparent',
														}}
														aria-hidden
													>
														{object.hasStorage && sizeBytes !== null && (
															<span
																className="block h-1 rounded"
																style={{
																	width: `${Math.max(4, (sizeBytes / largestBytes) * 100)}%`,
																	backgroundColor: theme.colors.accent,
																}}
															/>
														)}
													</span>
													<span
														className="shrink-0 flex justify-end text-2xs tabular-nums whitespace-nowrap"
														style={{ width: SIZE_WIDTH, color: theme.colors.textDim }}
													>
														{!object.hasStorage ? null : pending ? (
															<SkeletonBox theme={theme} className="h-2.5 w-9" />
														) : (
															<span data-testid={`sqlite-rail-size-${object.name}`}>
																{sizeBytes !== null ? formatSize(sizeBytes) : '?'}
															</span>
														)}
													</span>
												</>
											)}
											{showCount && (
												<span
													className="shrink-0 flex justify-end text-2xs tabular-nums whitespace-nowrap"
													style={{ width: COUNT_WIDTH, color: theme.colors.textDim }}
												>
													{!object.countable ? null : pending ? (
														<SkeletonBox theme={theme} className="h-2.5 w-8" />
													) : (
														rowCount !== null && (
															<span
																title={
																	measured?.rowCountCapped
																		? `At least ${formatCount(measured.rowCount ?? 0)} rows; counting stops there`
																		: `${rowCount} rows`
																}
																data-testid={`sqlite-rail-rows-${object.name}`}
															>
																{rowCount}
															</span>
														)
													)}
												</span>
											)}
										</button>
									);
								})}
							</div>
						);
					})}
				</div>

				<div
					className="px-3 py-2 flex flex-col gap-1.5"
					style={{ borderTop: `1px solid ${theme.colors.border}` }}
				>
					{internalCount > 0 && (
						<HeaderActionButton
							theme={theme}
							variant="ghost"
							size="compact"
							onClick={onToggleInternal}
							className="self-start"
							testId="sqlite-rail-toggle-internal"
						>
							{showInternal
								? 'Hide internal objects'
								: `Show ${internalCount} internal object${internalCount === 1 ? '' : 's'}`}
						</HeaderActionButton>
					)}
					{list.sizeNote && (
						<span className="text-2xs" style={{ color: theme.colors.textDim }}>
							{list.sizeNote}
						</span>
					)}
				</div>
			</div>
		</div>
	);
}
