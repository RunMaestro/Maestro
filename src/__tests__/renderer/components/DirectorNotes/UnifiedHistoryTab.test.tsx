import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { UnifiedHistoryTab as RawUnifiedHistoryTab } from '../../../../renderer/components/DirectorNotes/UnifiedHistoryTab';

import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

import { mockTheme } from '../../../helpers/mockTheme';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';

// Lookback is owned by DirectorNotesModal in real use; tests use this
// stateful wrapper so we can keep `<UnifiedHistoryTab ... />` ergonomics.
function UnifiedHistoryTab(
	props: Omit<
		React.ComponentProps<typeof RawUnifiedHistoryTab>,
		'lookbackHours' | 'onLookbackChange'
	>
) {
	const [hours, setHours] = useState<number | null>(() => {
		const days = mockDirNotesSettings.defaultLookbackDays;
		if (days <= 0) return null;
		const target = days * 24;
		for (const h of [24, 72, 168, 336, 720, 4320, 8760]) {
			if (h >= target) return h;
		}
		return null;
	});
	return <RawUnifiedHistoryTab {...props} lookbackHours={hours} onLookbackChange={setHours} />;
}
// Mock useSettings hook (mutable so individual tests can override)
const mockDirNotesSettings = vi.hoisted(() => ({
	provider: 'claude-code' as const,
	defaultLookbackDays: 7,
}));

vi.mock('../../../../renderer/hooks/settings/useSettings', () => ({
	useSettings: () => ({
		directorNotesSettings: mockDirNotesSettings,
	}),
}));

// Mock useListNavigation
const mockHandleKeyDown = vi.fn();
const mockSetSelectedIndex = vi.fn();
let mockOnSelect: ((index: number) => void) | undefined;
let mockOnSelectAlternate: ((index: number) => void) | undefined;
let mockRowResumes: Array<() => Promise<boolean>> = [];
let mockDetailResume: (() => Promise<boolean>) | undefined;

vi.mock('../../../../renderer/hooks/keyboard/useListNavigation', () => ({
	useListNavigation: (opts: any) => {
		mockOnSelect = opts.onSelect;
		mockOnSelectAlternate = opts.onSelectAlternate;
		return {
			selectedIndex: -1,
			setSelectedIndex: mockSetSelectedIndex,
			handleKeyDown: mockHandleKeyDown,
		};
	},
}));

// Mock @tanstack/react-virtual. The options are captured so tests can assert on
// virtualization config the DOM can't show (jsdom has no layout, so real
// measurement never runs) - notably `getItemKey`, which controls whether the
// measurement cache follows an entry or its slot.
const capturedVirtualizerOpts: any[] = [];
vi.mock('@tanstack/react-virtual', () => ({
	useVirtualizer: (opts: any) => ({
		getVirtualItems: () =>
			Array.from({ length: Math.min(opts.count, 20) }, (_, i) => ({
				index: i,
				start: i * 80,
				size: 80,
				key: `virtual-${i}`,
			})),
		getTotalSize: () => opts.count * 80,
		scrollToIndex: vi.fn(),
		measureElement: vi.fn(),
		__opts: capturedVirtualizerOpts.push(opts),
	}),
}));

// Mock HistoryDetailModal
vi.mock('../../../../renderer/components/HistoryDetailModal', () => ({
	HistoryDetailModal: ({ entry, onClose, onNavigate, onUpdate, onResumeSession }: any) => (
		<div
			data-testid="history-detail-modal"
			ref={() => {
				mockDetailResume = onResumeSession;
			}}
		>
			<span data-testid="detail-entry-summary">{entry?.summary}</span>
			<span data-testid="detail-entry-validated">{entry?.validated ? 'true' : 'false'}</span>
			<button data-testid="detail-close" onClick={onClose}>
				Close
			</button>
			<button
				data-testid="detail-navigate-next"
				onClick={() => onNavigate?.({ id: 'next', summary: 'Next entry' }, 1)}
			>
				Next
			</button>
			{onUpdate && (
				<button
					data-testid="detail-toggle-validated"
					onClick={() => onUpdate(entry.id, { validated: !entry.validated })}
				>
					Toggle Validated
				</button>
			)}
		</div>
	),
}));

// Mock History sub-components
vi.mock('../../../../renderer/components/History', () => ({
	ActivityGraph: ({ entries, onBarClick, lookbackHours, onLookbackChange }: any) => (
		<div data-testid="activity-graph">
			<span data-testid="activity-entry-count">{entries.length}</span>
			<span data-testid="activity-lookback-hours">{lookbackHours ?? 'null'}</span>
			<button
				data-testid="bar-click"
				onClick={() => onBarClick?.(Date.now() - 3600000, Date.now())}
			>
				Click Bar
			</button>
			<button data-testid="lookback-change-168" onClick={() => onLookbackChange?.(168)}>
				1 Week
			</button>
			<button data-testid="lookback-change-null" onClick={() => onLookbackChange?.(null)}>
				All Time
			</button>
		</div>
	),
	HistoryEntryItem: ({
		entry,
		index,
		isSelected,
		onOpenDetailModal,
		showAgentName,
		onOpenSessionAsTab,
	}: any) => (
		<div
			data-testid={`history-entry-${index}`}
			ref={() => {
				mockRowResumes[index] = onOpenSessionAsTab;
			}}
			data-selected={isSelected}
			data-agent-name={showAgentName ? 'true' : 'false'}
			onClick={() => onOpenDetailModal?.(entry, index)}
		>
			<span>{entry.summary}</span>
			{showAgentName && entry.agentName && (
				<span data-testid={`agent-name-${index}`}>{entry.agentName}</span>
			)}
		</div>
	),
	HistoryFilterToggle: ({ activeFilters, onToggleFilter, visibleTypes }: any) => (
		<div data-testid="history-filter-toggle">
			<button
				data-testid="filter-auto"
				data-active={activeFilters.has('AUTO')}
				onClick={() => onToggleFilter('AUTO')}
			>
				AUTO
			</button>
			<button
				data-testid="filter-user"
				data-active={activeFilters.has('USER')}
				onClick={() => onToggleFilter('USER')}
			>
				USER
			</button>
			{visibleTypes?.includes('CUE') && (
				<button
					data-testid="filter-cue"
					data-active={activeFilters.has('CUE')}
					onClick={() => onToggleFilter('CUE')}
				>
					CUE
				</button>
			)}
		</div>
	),
	HistoryStatsBar: ({ stats }: any) => (
		<div data-testid="history-stats-bar">
			<span data-testid="stats-agents">{stats.agentCount}</span>
			<span data-testid="stats-sessions">{stats.sessionCount}</span>
			<span data-testid="stats-auto">{stats.autoCount}</span>
			<span data-testid="stats-user">{stats.userCount}</span>
			<span data-testid="stats-total">{stats.totalCount}</span>
		</div>
	),
	ESTIMATED_ROW_HEIGHT: 80,
	ESTIMATED_ROW_HEIGHT_SIMPLE: 60,
	LOOKBACK_OPTIONS: [
		{ label: '24 hours', hours: 24, bucketCount: 24 },
		{ label: '72 hours', hours: 72, bucketCount: 24 },
		{ label: '1 week', hours: 168, bucketCount: 28 },
		{ label: '2 weeks', hours: 336, bucketCount: 28 },
		{ label: '1 month', hours: 720, bucketCount: 30 },
		{ label: '6 months', hours: 4320, bucketCount: 24 },
		{ label: '1 year', hours: 8760, bucketCount: 24 },
		{ label: 'All time', hours: null, bucketCount: 24 },
	],
	UNIFIED_HISTORY_FILTERS_KEY: 'directorNotes.historyFilters',
	HISTORY_PANEL_FILTERS_KEY: 'historyPanel.filters',
	resolveInitialHistoryFilters: (key: string, maestroCueEnabled: boolean) => {
		try {
			const raw = localStorage.getItem(key);
			if (raw !== null) {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					const valid = parsed.filter((t) => ['USER', 'AGENT', 'RELAY', 'AUTO', 'CUE'].includes(t));
					const set = new Set<string>(valid);
					if (!maestroCueEnabled) set.delete('CUE');
					return set;
				}
			}
		} catch {
			// fall through to default
		}
		return new Set(
			maestroCueEnabled
				? ['USER', 'AGENT', 'RELAY', 'AUTO', 'CUE']
				: ['USER', 'AGENT', 'RELAY', 'AUTO']
		);
	},
	savePersistedHistoryFilters: (key: string, filters: Set<string>) => {
		try {
			localStorage.setItem(key, JSON.stringify([...filters]));
		} catch {
			// best-effort
		}
	},
}));

const mockGetUnifiedHistory = vi.fn();
const mockGetGraphData = vi.fn();
const mockGetOffsetForTimestamp = vi.fn();
const mockHistoryUpdate = vi.fn();

/** Default graph response - all-time aggregate, decoupled from the entry list. */
const createGraphDataResponse = () => ({
	buckets: Array.from({ length: 24 }, () => ({ auto: 0, user: 0, cue: 0 })),
	bucketCount: 24,
	earliestTimestamp: Date.now() - 24 * 60 * 60 * 1000,
	latestTimestamp: Date.now(),
	totalCount: 0,
	autoCount: 0,
	userCount: 0,
	cueCount: 0,
	cached: false,
	stats: {
		agentCount: 0,
		sessionCount: 0,
		autoCount: 0,
		userCount: 0,
		totalCount: 0,
	},
});

const createMockEntries = () => [
	{
		id: 'entry-1',
		type: 'USER' as const,
		timestamp: Date.now() - 1000,
		summary: 'User performed action A',
		sourceSessionId: 'session-1',
		agentName: 'Claude Code',
		projectPath: '/test',
	},
	{
		id: 'entry-2',
		type: 'AUTO' as const,
		timestamp: Date.now() - 2000,
		summary: 'Auto action B',
		sourceSessionId: 'session-2',
		agentName: 'Codex',
		projectPath: '/test',
		success: true,
		validated: false,
	},
	{
		id: 'entry-3',
		type: 'USER' as const,
		timestamp: Date.now() - 3000,
		summary: 'User performed action C',
		sourceSessionId: 'session-1',
		agentName: 'Claude Code',
		projectPath: '/test',
	},
];

/** Helper to create a paginated response */
const createPaginatedResponse = (entries: any[], hasMore = false, total?: number) => ({
	entries,
	total: total ?? entries.length,
	limit: 100,
	offset: 0,
	hasMore,
	stats: {
		agentCount: 2,
		sessionCount: 5,
		autoCount: entries.filter((e: any) => e.type === 'AUTO').length,
		userCount: entries.filter((e: any) => e.type === 'USER').length,
		totalCount: entries.length,
	},
});

/** The store's shortcut-usage state before any test records one. */
const initialKeyboardMasteryStats = useSettingsStore.getState().keyboardMasteryStats;

beforeEach(() => {
	// Install a fresh in-memory localStorage mock between tests so a filter
	// toggle in one test can't leak a restrictive selection (UNIFIED_HISTORY_FILTERS_KEY)
	// into later tests, which would hide entries and fail their assertions.
	// jsdom here provides no working Storage, so a mock is required. This
	// installs a fresh in-memory store, which also serves as the per-test reset.
	installLocalStorageMock();
	mockDirNotesSettings.defaultLookbackDays = 7;
	(window as any).maestro = {
		directorNotes: {
			getUnifiedHistory: mockGetUnifiedHistory,
			getGraphData: mockGetGraphData,
			getOffsetForTimestamp: mockGetOffsetForTimestamp,
			onHistoryEntryAdded: vi.fn().mockReturnValue(() => {}),
		},
		history: {
			update: mockHistoryUpdate,
		},
		// Needed by trackShortcutUsage (settings persistence + daily counter).
		settings: {
			set: vi.fn().mockResolvedValue(undefined),
		},
		stats: {
			recordShortcutUsage: vi.fn().mockResolvedValue(null),
		},
	};
	mockHistoryUpdate.mockResolvedValue(true);
	mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse(createMockEntries()));
	mockGetGraphData.mockResolvedValue(createGraphDataResponse());
	mockGetOffsetForTimestamp.mockResolvedValue(0);

	// Default: maestroCue disabled. Shortcut usage resets too: every test that
	// opens the search with Cmd+F records `searchDirectorNotes`, and the test
	// that asserts the first recording must not inherit one.
	useSettingsStore.setState({
		encoreFeatures: { directorNotes: false, usageStats: false, symphony: false, maestroCue: false },
		keyboardMasteryStats: initialKeyboardMasteryStats,
	});
});

afterEach(() => {
	vi.clearAllMocks();
	mockOnSelect = undefined;
	mockOnSelectAlternate = undefined;
	mockRowResumes = [];
	mockDetailResume = undefined;
});

describe('UnifiedHistoryTab', () => {
	describe('Row virtualization', () => {
		// Regression: the virtualizer's measurement cache is keyed by item key, and
		// the default key is the row INDEX. Filtering/searching swaps which entry
		// occupies each index, so every row inherited the measured height of
		// whatever used to sit in its slot - rendering as uneven gaps between cards
		// until something forced a remeasure. Keying by entry id makes a changed
		// list a cache miss instead of a wrong hit.
		it('keys row measurements by entry id, not by row index', async () => {
			capturedVirtualizerOpts.length = 0;
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => expect(capturedVirtualizerOpts.length).toBeGreaterThan(0));
			const { getItemKey } = capturedVirtualizerOpts.at(-1)!;
			expect(getItemKey).toBeTypeOf('function');

			await waitFor(() => {
				const latest = capturedVirtualizerOpts.at(-1)!;
				expect(latest.count).toBe(createMockEntries().length);
			});

			const opts = capturedVirtualizerOpts.at(-1)!;
			expect(opts.getItemKey(0)).toBe('entry-1');
			expect(opts.getItemKey(1)).toBe('entry-2');
			expect(opts.getItemKey(2)).toBe('entry-3');
		});

		it('falls back to the index when an entry is missing rather than throwing', async () => {
			capturedVirtualizerOpts.length = 0;
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => expect(capturedVirtualizerOpts.length).toBeGreaterThan(0));
			const { getItemKey } = capturedVirtualizerOpts.at(-1)!;
			// An out-of-range index can be requested transiently while the list
			// shrinks; the key function must stay total.
			expect(() => getItemKey(9999)).not.toThrow();
			expect(getItemKey(9999)).toBe(9999);
		});
	});

	describe('Loading and Data Fetching', () => {
		it('shows loading state initially', () => {
			mockGetUnifiedHistory.mockReturnValue(new Promise(() => {}));
			render(<UnifiedHistoryTab theme={mockTheme} />);

			expect(screen.getByText('Loading history...')).toBeInTheDocument();
		});

		it('fetches unified history on mount using default lookback from settings', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(mockGetUnifiedHistory).toHaveBeenCalledWith({
					lookbackDays: 7,
					// All visible types selected by default; pushed to the server so
					// pagination spans the filtered dataset (maestroCue disabled here).
					filter: ['USER', 'AGENT', 'RELAY', 'AUTO'],
					limit: 100,
					offset: 0,
				});
			});
		});

		it('fetches graph data for the current lookback (1 week → bucketCount 28)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			// Default lookback is 7 days → 168h → "1 week" → bucketCount 28.
			// The lookback hours are passed through so the server caches a
			// distinct aggregate per window.
			await waitFor(() => {
				expect(mockGetGraphData).toHaveBeenCalledWith(28, 168);
			});
		});

		it('fetches all-time history when defaultLookbackDays is 0', async () => {
			mockDirNotesSettings.defaultLookbackDays = 0;
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(mockGetUnifiedHistory).toHaveBeenCalledWith({
					lookbackDays: 0,
					filter: ['USER', 'AGENT', 'RELAY', 'AUTO'],
					limit: 100,
					offset: 0,
				});
			});
			expect(screen.getByTestId('activity-lookback-hours')).toHaveTextContent('null');
		});

		it('shows empty state when no entries found', async () => {
			mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse([]));
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				// With defaultLookbackDays=7, lookbackHours=168 (not null), so time-range message shown
				expect(screen.getByText(/No history entries in this time range/)).toBeInTheDocument();
			});
		});

		it('renders entries from all sessions (aggregated)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
				expect(screen.getByText('Auto action B')).toBeInTheDocument();
				expect(screen.getByText('User performed action C')).toBeInTheDocument();
			});
		});

		it('displays total entry count', async () => {
			mockGetUnifiedHistory.mockResolvedValue(
				createPaginatedResponse(createMockEntries(), false, 3)
			);
			render(<UnifiedHistoryTab theme={mockTheme} />);

			// The activity graph mock also shows entry count via data-testid="activity-entry-count",
			// and the component renders a separate entry count badge. Use getAllByText to account for both.
			await waitFor(() => {
				const matches = screen.getAllByText('3');
				expect(matches.length).toBeGreaterThanOrEqual(1);
			});
		});

		it('displays loaded/total when more entries exist', async () => {
			mockGetUnifiedHistory.mockResolvedValue(
				createPaginatedResponse(createMockEntries(), true, 250)
			);
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('3/250')).toBeInTheDocument();
			});
		});
	});

	describe('Stats Bar', () => {
		it('renders stats bar with aggregate counts after loading', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-stats-bar')).toBeInTheDocument();
				expect(screen.getByTestId('stats-agents')).toHaveTextContent('2');
				expect(screen.getByTestId('stats-sessions')).toHaveTextContent('5');
			});
		});

		it('does not render stats bar when no entries exist', async () => {
			mockGetUnifiedHistory.mockResolvedValue({
				...createPaginatedResponse([]),
				stats: { agentCount: 0, sessionCount: 0, autoCount: 0, userCount: 0, totalCount: 0 },
			});
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText(/No history entries in this time range/)).toBeInTheDocument();
			});
			expect(screen.queryByTestId('history-stats-bar')).not.toBeInTheDocument();
		});

		it('does not render stats bar while loading', () => {
			mockGetUnifiedHistory.mockReturnValue(new Promise(() => {}));
			render(<UnifiedHistoryTab theme={mockTheme} />);

			expect(screen.queryByTestId('history-stats-bar')).not.toBeInTheDocument();
		});
	});

	describe('Filter Toggle', () => {
		it('renders filter toggle with AUTO and USER filters', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-filter-toggle')).toBeInTheDocument();
				expect(screen.getByTestId('filter-auto')).toBeInTheDocument();
				expect(screen.getByTestId('filter-user')).toBeInTheDocument();
			});
		});

		it('both filters are active by default', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('filter-auto')).toHaveAttribute('data-active', 'true');
				expect(screen.getByTestId('filter-user')).toHaveAttribute('data-active', 'true');
			});
		});

		it('toggles AUTO filter to hide AUTO entries', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('Auto action B')).toBeInTheDocument();
			});

			// Toggle AUTO off
			await act(async () => {
				fireEvent.click(screen.getByTestId('filter-auto'));
			});

			// AUTO entries should be hidden
			await waitFor(() => {
				expect(screen.queryByText('Auto action B')).not.toBeInTheDocument();
			});

			// USER entries should remain
			expect(screen.getByText('User performed action A')).toBeInTheDocument();
		});

		it('hides CUE filter when maestroCue is disabled', async () => {
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: false,
					symphony: false,
					maestroCue: false,
				},
			});

			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('filter-auto')).toBeInTheDocument();
				expect(screen.getByTestId('filter-user')).toBeInTheDocument();
			});

			expect(screen.queryByTestId('filter-cue')).not.toBeInTheDocument();
		});

		it('shows CUE filter when maestroCue is enabled', async () => {
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: false,
					symphony: false,
					maestroCue: true,
				},
			});

			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('filter-cue')).toBeInTheDocument();
			});
		});

		it('blames the filter, not the fleet, when the pills empty the list', async () => {
			// The pill selection is sent to the main process as `filter`, and
			// since CUE-HISTORY-02 Cue rows live in `cue_events` and are not
			// queried at all when CUE is off. So an empty response with a pill
			// switched off must NOT be reported as "no history entries found".
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: false,
					symphony: false,
					maestroCue: true,
				},
			});
			const cueEntry = {
				...createMockEntries()[0],
				id: 'cue-only-1',
				type: 'CUE',
				summary: 'Nightly sweep finished',
			};
			// Mirror the handler: serve rows only for the requested types.
			mockGetUnifiedHistory.mockImplementation(async (options: { filter?: string[] }) =>
				createPaginatedResponse(
					(options?.filter ?? []).includes('CUE') ? [cueEntry] : [],
					false,
					(options?.filter ?? []).includes('CUE') ? 1 : 0
				)
			);

			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('Nightly sweep finished')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByTestId('filter-cue'));

			await waitFor(() => {
				expect(screen.getByText('No entries match the current filters.')).toBeInTheDocument();
			});
			expect(screen.queryByText(/No history entries/)).not.toBeInTheDocument();
		});
	});

	// The search used to filter only the loaded page (the newest 100 rows of
	// thousands), and only on summary + agent name, so a match on an older
	// entry or on the tab-name pill came back "No entries matching".
	describe('Search', () => {
		const openSearchAndType = async (query: string) => {
			const listContainer = screen.getByText('User performed action A').closest('[tabindex="0"]');
			act(() => {
				fireEvent.keyDown(listContainer!, { key: 'f', metaKey: true });
			});
			const input = await screen.findByPlaceholderText(/Search summaries/);
			fireEvent.change(input, { target: { value: query } });
		};

		it('sends the query to the main process so it covers the whole window', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);
			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			await openSearchAndType('  persona ');

			await waitFor(() => {
				expect(mockGetUnifiedHistory).toHaveBeenLastCalledWith(
					expect.objectContaining({ search: 'persona', offset: 0 })
				);
			});
		});

		it('keeps a server match whose only hit is the tab name', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);
			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			mockGetUnifiedHistory.mockResolvedValue(
				createPaginatedResponse(
					[
						{
							id: 'tab-name-hit',
							type: 'USER' as const,
							timestamp: Date.now() - 5000,
							summary: 'Confirmed that no desktop exists on docker01',
							sessionName: 'Banaco Persona Desktop Setup Check',
							sourceSessionId: 'session-9',
							agentName: 'Proxmox',
							projectPath: '/test',
						},
					],
					false,
					37
				)
			);
			await openSearchAndType('persona');

			await waitFor(() => {
				expect(
					screen.getByText('Confirmed that no desktop exists on docker01')
				).toBeInTheDocument();
			});
			// The badge beside the input counts matches across the window, not
			// the rows loaded so far.
			expect(screen.getByText('37')).toBeInTheDocument();
		});

		it('names the lookback window when nothing matches', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);
			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse([]));
			await openSearchAndType('nothing-here');

			expect(
				await screen.findByText('No entries matching "nothing-here" in this lookback window.')
			).toBeInTheDocument();
		});
	});

	describe('Activity Graph', () => {
		it('renders activity graph with entries', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('activity-graph')).toBeInTheDocument();
			});
		});

		it('does not pass loaded entries to activity graph (graph is server-aggregated)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('activity-entry-count')).toHaveTextContent('0');
			});
		});

		it('renders the activity graph with the current lookback (drives both graph window and entry list)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				// Default lookback: 7 days → 168 hours.
				expect(screen.getByTestId('activity-lookback-hours')).toHaveTextContent('168');
			});
		});

		it('re-fetches history with new lookback when graph lookback changes', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(mockGetUnifiedHistory).toHaveBeenCalledWith(
					expect.objectContaining({ lookbackDays: 7 })
				);
			});

			mockGetUnifiedHistory.mockClear();
			mockGetUnifiedHistory.mockResolvedValue(
				createPaginatedResponse(createMockEntries().slice(0, 1))
			);

			// Change lookback to "All Time" (null hours = 0 days) - different from initial 168h
			await act(async () => {
				fireEvent.click(screen.getByTestId('lookback-change-null'));
			});

			await waitFor(() => {
				expect(mockGetUnifiedHistory).toHaveBeenCalledWith(
					expect.objectContaining({ lookbackDays: 0, offset: 0 })
				);
			});
		});

		it('refetches graph data when the lookback changes (cache miss → fresh aggregate)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(mockGetGraphData).toHaveBeenCalledWith(28, 168);
			});

			mockGetUnifiedHistory.mockResolvedValue(
				createPaginatedResponse(createMockEntries().slice(0, 1))
			);
			mockGetGraphData.mockClear();

			// Switch to "All Time" (null hours).
			await act(async () => {
				fireEvent.click(screen.getByTestId('lookback-change-null'));
			});

			// New lookback fires a fresh getGraphData call so the server
			// returns the corresponding cached (or freshly-built) aggregate.
			await waitFor(() => {
				expect(mockGetGraphData).toHaveBeenCalledWith(24, null);
			});
			// And the graph display reflects the new selection.
			await waitFor(() => {
				expect(screen.getByTestId('activity-lookback-hours')).toHaveTextContent('null');
			});
		});

		it('does not pass loaded entries to the activity graph (server buckets are authoritative)', async () => {
			// Initial load returns 3 entries with hasMore=true
			mockGetUnifiedHistory.mockResolvedValueOnce(
				createPaginatedResponse(createMockEntries(), true, 6)
			);

			render(<UnifiedHistoryTab theme={mockTheme} />);

			// Graph never sees the entry array - its buckets come from the
			// cached server-side aggregate via getGraphData().
			await waitFor(() => {
				expect(screen.getByTestId('activity-entry-count')).toHaveTextContent('0');
			});
			expect(mockGetGraphData).toHaveBeenCalled();
		});
	});

	describe('Keyboard Navigation', () => {
		it('list container has tabIndex for focus', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-0')).toBeInTheDocument();
			});

			// The list container should be focusable
			const listContainer = screen.getByTestId('history-entry-0').closest('[tabindex]');
			expect(listContainer).toHaveAttribute('tabindex', '0');
		});

		it('delegates keyDown events to list navigation handler', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			const listContainer = screen.getByText('User performed action A').closest('[tabindex="0"]');
			expect(listContainer).toBeTruthy();

			// Simulate arrow key press
			fireEvent.keyDown(listContainer!, { key: 'ArrowDown' });

			expect(mockHandleKeyDown).toHaveBeenCalled();
		});

		it('records searchDirectorNotes shortcut usage when Cmd+F opens the search', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			const beforeUsed = useSettingsStore.getState().keyboardMasteryStats.usedShortcuts;
			expect(beforeUsed).not.toContain('searchDirectorNotes');

			const listContainer = screen.getByText('User performed action A').closest('[tabindex="0"]');
			expect(listContainer).toBeTruthy();

			act(() => {
				fireEvent.keyDown(listContainer!, { key: 'f', metaKey: true });
			});

			const afterUsed = useSettingsStore.getState().keyboardMasteryStats.usedShortcuts;
			expect(afterUsed).toContain('searchDirectorNotes');
			expect(vi.mocked(window.maestro.stats.recordShortcutUsage)).toHaveBeenCalledWith(
				expect.any(Number),
				'searchDirectorNotes'
			);
		});

		it('opens detail modal via onSelect callback (Enter key)', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			// Simulate onSelect being called (which happens when Enter is pressed in useListNavigation)
			expect(mockOnSelect).toBeDefined();
			await act(async () => {
				mockOnSelect!(0);
			});

			await waitFor(() => {
				expect(screen.getByTestId('history-detail-modal')).toBeInTheDocument();
			});
		});

		// Cmd+Enter is the list's second verb: jump to where the work happened
		// instead of reading about it. It goes to the agent AND the tab, so it
		// must match what clicking the entry's session pill does.
		it('jumps to the entry session via onSelectAlternate (Cmd+Enter)', async () => {
			const entries = createMockEntries();
			entries[0] = {
				...entries[0],
				agentSessionId: 'agent-sess-abc',
				sessionName: 'Named Session',
			};
			mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse(entries));

			const onResumeSession = vi.fn().mockResolvedValue(true);
			render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			expect(mockOnSelectAlternate).toBeDefined();
			await act(async () => {
				mockOnSelectAlternate!(0);
			});

			// Both ids travel: the agent to switch to, and the session to open there -
			// plus the recorded name, which is the only surviving copy once the tab
			// that carried it is closed.
			expect(onResumeSession).toHaveBeenCalledWith(
				'session-1',
				'agent-sess-abc',
				'Named Session',
				'/test',
				{ targetSessionId: 'session-1', nativeSessionBinding: undefined },
				expect.any(Function)
			);
			// The keyboard route does not open a detail modal.
			expect(screen.queryByTestId('history-detail-modal')).not.toBeInTheDocument();
		});

		// An entry with no recorded session has nowhere to jump. Saying so beats
		// a shortcut that appears to do nothing.
		it('says so instead of jumping when the entry has no session', async () => {
			const onResumeSession = vi.fn();
			render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			await act(async () => {
				mockOnSelectAlternate!(0);
			});

			expect(onResumeSession).not.toHaveBeenCalled();
		});

		// Without a resume handler there is nowhere to jump, so the hook must not
		// be handed an alternate action that would silently do nothing.
		it('offers no alternate action when onResumeSession is absent', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText('User performed action A')).toBeInTheDocument();
			});

			expect(mockOnSelectAlternate).toBeUndefined();
		});
	});

	describe('Recorded resume scope', () => {
		it.each(['row', 'keyboard', 'detail'])(
			'forwards the exact %s record despite native-ID collisions',
			async (route) => {
				const entries = createMockEntries().map((entry, index) => ({
					...entry,
					sourceSessionId: `owner-${index}`,
					sessionId: 'wrong-owner',
					agentSessionId: 'shared-native-id',
					sessionName: `Recorded ${index}`,
					projectPath: `/recorded-${index}`,
					nativeSessionBinding: {
						version: 1,
						state: 'bound',
						provider: 'grok',
						nativeSessionId: 'shared-native-id',
						accountRef: `account-${index}`,
						host: { kind: 'ssh', identity: `host-${index}` },
						cwd: `/recorded-${index}`,
					},
				}));
				mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse(entries));
				const onResumeSession = vi.fn().mockResolvedValue(true);
				render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);
				await screen.findByTestId('history-entry-2');
				for (const [index, entry] of entries.entries()) {
					if (route === 'detail') fireEvent.click(screen.getByTestId(`history-entry-${index}`));
					await act(async () => {
						if (route === 'keyboard') mockOnSelectAlternate!(index);
						else
							expect(await (route === 'row' ? mockRowResumes[index]() : mockDetailResume!())).toBe(
								true
							);
					});
					expect(onResumeSession).toHaveBeenLastCalledWith(
						entry.sourceSessionId,
						entry.agentSessionId,
						entry.sessionName,
						entry.projectPath,
						{
							targetSessionId: entry.sourceSessionId,
							nativeSessionBinding: entry.nativeSessionBinding,
						},
						expect.any(Function)
					);
					const binding = onResumeSession.mock.lastCall![4].nativeSessionBinding;
					expect(binding).not.toBe(entry.nativeSessionBinding);
					binding.host.identity = 'caller mutation';
					expect(entry.nativeSessionBinding.host.identity).toBe(`host-${index}`);
				}
			}
		);

		it.each(['owner', 'binding', 'unknown'])('keeps missing %s scope honest', async (missing) => {
			const entry = {
				...createMockEntries()[0],
				agentSessionId: 'native',
				sourceSessionId: missing === 'owner' ? undefined : 'owner',
				nativeSessionBinding:
					missing === 'unknown' ? { version: 1, state: 'unknown', reason: 'legacy' } : undefined,
			};
			mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse([entry]));
			const onResumeSession = vi.fn().mockResolvedValue(false);
			render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);
			await screen.findByTestId('history-entry-0');
			await expect(mockRowResumes[0]()).resolves.toBe(false);
			if (missing === 'owner') expect(onResumeSession).not.toHaveBeenCalled();
			else
				expect(onResumeSession.mock.lastCall![4]).toEqual({
					targetSessionId: 'owner',
					nativeSessionBinding: entry.nativeSessionBinding,
				});
		});

		it.each([true, false, undefined, 'rejected'] as const)(
			'propagates %s without fabricating success',
			async (outcome) => {
				const entry = { ...createMockEntries()[0], agentSessionId: 'native' };
				mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse([entry]));
				const onResumeSession = vi
					.fn()
					.mockImplementation(() =>
						outcome === 'rejected' ? Promise.reject(new Error('resume failed')) : outcome
					);
				render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);
				await screen.findByTestId('history-entry-0');
				fireEvent.click(screen.getByTestId('history-entry-0'));
				if (outcome === 'rejected')
					await expect(mockDetailResume!()).rejects.toThrow('resume failed');
				else await expect(mockDetailResume!()).resolves.toBe(outcome === true);
			}
		);

		it.each(['selection', 'newer', 'parked', 'unmount'])(
			'invalidates deferred resume after %s',
			async (change) => {
				const entries = createMockEntries().map((entry) => ({
					...entry,
					agentSessionId: 'native',
				}));
				mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse(entries));
				let resolve!: (value: boolean) => void;
				const promise = new Promise<boolean>((done) => {
					resolve = done;
				});
				const onResumeSession = vi.fn().mockReturnValue(promise);
				const { rerender, unmount } = render(
					<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />
				);
				await screen.findByTestId('history-entry-0');
				const pending = mockRowResumes[0]();
				const isCurrent = onResumeSession.mock.lastCall![5];
				expect(isCurrent()).toBe(true);
				if (change === 'selection') fireEvent.click(screen.getByTestId('history-entry-1'));
				if (change === 'newer')
					await act(async () => {
						mockOnSelectAlternate!(1);
					});
				if (change === 'parked') {
					rerender(
						<UnifiedHistoryTab
							theme={mockTheme}
							onResumeSession={onResumeSession}
							isActive={false}
						/>
					);
					rerender(
						<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} isActive />
					);
				}
				if (change === 'unmount') unmount();
				expect(isCurrent()).toBe(false);
				await act(async () => {
					resolve(true);
					expect(await pending).toBe(false);
				});
			}
		);

		it('keeps a deferred resume current when a live entry streams in', async () => {
			const entries = createMockEntries().map((entry) => ({
				...entry,
				agentSessionId: 'native',
			}));
			mockGetUnifiedHistory.mockResolvedValue(createPaginatedResponse(entries));
			let pushLive!: (entry: unknown, sourceSessionId: string) => void;
			vi.mocked(window.maestro.directorNotes.onHistoryEntryAdded).mockImplementation(
				(callback: (entry: unknown, sourceSessionId: string) => void) => {
					pushLive = callback;
					return () => {};
				}
			);
			let resolve!: (value: boolean) => void;
			const onResumeSession = vi.fn().mockReturnValue(
				new Promise<boolean>((done) => {
					resolve = done;
				})
			);
			render(<UnifiedHistoryTab theme={mockTheme} onResumeSession={onResumeSession} />);
			await screen.findByTestId('history-entry-0');
			const pending = mockRowResumes[0]();
			const isCurrent = onResumeSession.mock.lastCall![5];

			// Cue and other agents write history constantly; a refreshed list is not a new selection.
			await act(async () => {
				pushLive({ ...entries[0], id: 'live-entry', timestamp: Date.now() }, 'session-1');
				await new Promise((done) => setTimeout(done, 50));
			});
			expect(screen.getByTestId(`history-entry-${entries.length}`)).toBeInTheDocument();
			expect(isCurrent()).toBe(true);
			await act(async () => {
				resolve(true);
				expect(await pending).toBe(true);
			});
		});
	});

	describe('Detail Modal', () => {
		it('opens detail modal when clicking an entry', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-0')).toBeInTheDocument();
			});

			// Click entry
			fireEvent.click(screen.getByTestId('history-entry-0'));

			await waitFor(() => {
				expect(screen.getByTestId('history-detail-modal')).toBeInTheDocument();
				expect(screen.getByTestId('detail-entry-summary')).toHaveTextContent(
					'User performed action A'
				);
			});
		});

		it('closes detail modal', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-0')).toBeInTheDocument();
			});

			// Open modal
			fireEvent.click(screen.getByTestId('history-entry-0'));
			expect(screen.getByTestId('history-detail-modal')).toBeInTheDocument();

			// Close modal
			fireEvent.click(screen.getByTestId('detail-close'));
			expect(screen.queryByTestId('history-detail-modal')).not.toBeInTheDocument();
		});

		it('passes onUpdate to detail modal for validation toggle', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-1')).toBeInTheDocument();
			});

			// Open modal for AUTO entry (entry-2 at index 1)
			fireEvent.click(screen.getByTestId('history-entry-1'));
			expect(screen.getByTestId('history-detail-modal')).toBeInTheDocument();

			// The toggle-validated button should be present (onUpdate is wired)
			expect(screen.getByTestId('detail-toggle-validated')).toBeInTheDocument();

			// Click to validate
			await act(async () => {
				fireEvent.click(screen.getByTestId('detail-toggle-validated'));
			});

			expect(mockHistoryUpdate).toHaveBeenCalledWith('entry-2', { validated: true }, 'session-2');
		});

		it('updates local state after successful validation toggle', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-1')).toBeInTheDocument();
			});

			// Open modal for AUTO entry
			fireEvent.click(screen.getByTestId('history-entry-1'));

			// Initially not validated
			expect(screen.getByTestId('detail-entry-validated')).toHaveTextContent('false');

			// Toggle validated
			await act(async () => {
				fireEvent.click(screen.getByTestId('detail-toggle-validated'));
			});

			// Modal entry state should update
			await waitFor(() => {
				expect(screen.getByTestId('detail-entry-validated')).toHaveTextContent('true');
			});
		});

		it('passes filteredEntries and navigation props to detail modal', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-0')).toBeInTheDocument();
			});

			// Open modal
			fireEvent.click(screen.getByTestId('history-entry-0'));

			// Navigate to next entry via detail modal
			await act(async () => {
				fireEvent.click(screen.getByTestId('detail-navigate-next'));
			});

			// setSelectedIndex should be called with new index
			expect(mockSetSelectedIndex).toHaveBeenCalledWith(1);
		});
	});

	describe('Agent Name Display', () => {
		it('passes showAgentName prop to HistoryEntryItem', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				const entry = screen.getByTestId('history-entry-0');
				expect(entry).toHaveAttribute('data-agent-name', 'true');
			});
		});

		it('renders agent names for entries from different sessions', async () => {
			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByTestId('agent-name-0')).toHaveTextContent('Claude Code');
				expect(screen.getByTestId('agent-name-1')).toHaveTextContent('Codex');
			});
		});
	});

	describe('File Tree Props', () => {
		it('passes fileTree and onFileClick to HistoryDetailModal', async () => {
			const fileTree = [{ name: 'test.ts', path: '/test.ts' }];
			const onFileClick = vi.fn();

			render(
				<UnifiedHistoryTab theme={mockTheme} fileTree={fileTree as any} onFileClick={onFileClick} />
			);

			await waitFor(() => {
				expect(screen.getByTestId('history-entry-0')).toBeInTheDocument();
			});

			// Open detail modal to verify fileTree is passed
			fireEvent.click(screen.getByTestId('history-entry-0'));
			expect(screen.getByTestId('history-detail-modal')).toBeInTheDocument();
		});
	});

	describe('Error Handling', () => {
		it('shows empty state on fetch error', async () => {
			mockGetUnifiedHistory.mockRejectedValue(new Error('Network error'));

			render(<UnifiedHistoryTab theme={mockTheme} />);

			await waitFor(() => {
				expect(screen.getByText(/No history entries in this time range/)).toBeInTheDocument();
			});
		});
	});
});

// Phone: the activity graph wraps onto its own full-width line. Beside the
// search button and three filter pills it was squeezed to ~50px and its two
// axis labels printed on top of each other.
vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));
import { usePhoneLayout } from '../../../../renderer/hooks/ui/useViewportBreakpoint';

describe('UnifiedHistoryTab on a phone', () => {
	afterEach(() => {
		vi.mocked(usePhoneLayout).mockReturnValue(false);
	});

	it('gives the activity graph its own full-width row', async () => {
		vi.mocked(usePhoneLayout).mockReturnValue(true);
		render(<UnifiedHistoryTab theme={mockTheme} />);
		const graph = await screen.findByTestId('activity-graph');
		expect(graph.parentElement).toHaveClass('basis-full');
	});

	it('keeps the graph inline on desktop', async () => {
		vi.mocked(usePhoneLayout).mockReturnValue(false);
		render(<UnifiedHistoryTab theme={mockTheme} />);
		const graph = await screen.findByTestId('activity-graph');
		expect(graph.parentElement).toHaveClass('contents');
	});
});
