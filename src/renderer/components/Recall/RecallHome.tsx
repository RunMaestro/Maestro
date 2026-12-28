/**
 * What Search shows before anything is typed: recent searches and the tabs with
 * the newest activity, in one centered column under the search box. The box
 * keeps the caret; the modal owns the selection, so the arrows and Enter work
 * here exactly as they do over results.
 */
import type { MouseEvent, RefObject } from 'react';
import { History, MessageSquare, ScanSearch } from 'lucide-react';
import type { Theme } from '../../types';
import { EmptyStatePlaceholder } from '../ui/EmptyStatePlaceholder';
import { MiniBadge } from '../ui/MiniBadge';
import { formatRelativeTime } from '../../utils/formatters';
import { RECALL_TAB_STATE_LABELS, type RecallRecentTab } from '../../utils/recallSearch';
import { RECALL_TAB_STATE_TITLES } from './RecallTabPreview';

export type RecallHomeRow =
	| { kind: 'search'; key: string; query: string }
	| { kind: 'recent-tab'; key: string; tab: RecallRecentTab };

interface RecallHomeProps {
	theme: Theme;
	rows: RecallHomeRow[];
	/** The highlighted row, or -1 while typed text is on its way to a search. */
	selectedIndex: number;
	selectedRowRef: RefObject<HTMLButtonElement>;
	onActivate: (row: RecallHomeRow) => void;
	onClearSearches: () => void;
	/** Keeps the caret in the search box when a control here is pressed. */
	onControlMouseDown: (e: MouseEvent) => void;
}

export function RecallHome({
	theme,
	rows,
	selectedIndex,
	selectedRowRef,
	onActivate,
	onClearSearches,
	onControlMouseDown,
}: RecallHomeProps) {
	if (rows.length === 0) {
		return (
			<div className="flex-1 flex items-center justify-center" data-testid="recall-home">
				<EmptyStatePlaceholder
					theme={theme}
					icon={<ScanSearch className="w-12 h-12" />}
					title="Find any message or tab, from any agent"
				/>
			</div>
		);
	}
	return (
		<div
			className="flex-1 min-h-0 overflow-y-auto animate-in select-none"
			data-testid="recall-home"
		>
			<div
				className="mx-auto w-full max-w-2xl px-4 py-6"
				role="listbox"
				aria-label="Recent searches and tabs"
			>
				{rows.map((row, index) => {
					const isSelected = index === selectedIndex;
					const startsSection = rows[index - 1]?.kind !== row.kind;
					return (
						<div key={row.key} className={startsSection && index > 0 ? 'mt-6' : undefined}>
							{startsSection && (
								<div
									className="px-3 pb-1.5 flex items-center justify-between text-2xs font-semibold uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									<span>{row.kind === 'search' ? 'Recent searches' : 'Jump back in'}</span>
									{row.kind === 'search' && (
										<button
											type="button"
											onMouseDown={onControlMouseDown}
											onClick={onClearSearches}
											aria-label="Clear recent searches"
											data-testid="recall-clear-recent"
											className="font-normal normal-case tracking-normal hover:underline"
										>
											Clear
										</button>
									)}
								</div>
							)}
							<button
								ref={isSelected ? selectedRowRef : undefined}
								type="button"
								role="option"
								aria-selected={isSelected}
								tabIndex={-1}
								onMouseDown={onControlMouseDown}
								onClick={() => onActivate(row)}
								data-testid={row.kind === 'search' ? 'recall-recent-search' : 'recall-recent-tab'}
								className="w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-sm text-left min-w-0 hover:bg-white/5"
								style={{
									color: theme.colors.textMain,
									backgroundColor: isSelected ? theme.colors.accentDim : undefined,
								}}
							>
								{row.kind === 'search' ? (
									<>
										<History className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
										<span className="truncate">{row.query}</span>
									</>
								) : (
									<>
										<MessageSquare
											className="w-4 h-4 shrink-0"
											style={{ color: theme.colors.textDim }}
										/>
										<span className="truncate">{row.tab.tabName}</span>
										{row.tab.tabState !== 'open' && (
											<MiniBadge
												theme={theme}
												label={RECALL_TAB_STATE_LABELS[row.tab.tabState]}
												title={RECALL_TAB_STATE_TITLES[row.tab.tabState]}
											/>
										)}
										{row.tab.agentName !== row.tab.tabName && (
											<span className="truncate text-xs" style={{ color: theme.colors.textDim }}>
												{row.tab.agentName}
											</span>
										)}
										<span
											className="ml-auto shrink-0 text-xs"
											style={{ color: theme.colors.textDim }}
										>
											{formatRelativeTime(row.tab.timestamp)}
										</span>
									</>
								)}
							</button>
						</div>
					);
				})}
			</div>
		</div>
	);
}
