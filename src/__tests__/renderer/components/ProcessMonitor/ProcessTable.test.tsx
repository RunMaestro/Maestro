import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessTable } from '../../../../renderer/components/ProcessMonitor/ProcessTable';
import type {
	ProcessRow,
	ProcessTableEntry,
} from '../../../../renderer/components/ProcessMonitor/types';
import type { Theme } from '../../../../renderer/types';
import { restorePointer, setCoarsePointer } from '../../../helpers/mockPointer';

const theme: Theme = {
	id: 'test',
	name: 'test',
	mode: 'dark',
	colors: {
		bgMain: '#000',
		bgSidebar: '#111',
		bgActivity: '#222',
		textMain: '#fff',
		textDim: '#888',
		accent: '#7b2cbf',
		border: '#333',
		success: '#22c55e',
		warning: '#f59e0b',
		error: '#ef4444',
		info: '#3b82f6',
		bgAccentHover: '#9333ea',
	},
};

const row: ProcessRow = {
	id: 'process-1',
	process: {
		sessionId: 'session-1-ai-tab-a',
		toolType: 'claude-code',
		pid: 12345,
		cwd: '/p',
		isTerminal: false,
		isBatchMode: false,
		cpuPercent: 12.34,
		memoryBytes: 2 * 1024 * 1024,
	},
	type: 'ai',
	section: { id: 'group-root', label: 'Ungrouped Agents', order: 0 },
	agentName: 'My Agent',
	taskName: 'Review',
	providerLabel: 'Claude Code',
	hostMode: 'local',
	modeAgent: { id: 'session-1' },
	sessionId: 'session-1',
	tabId: 'tab-a',
};
const rowEntry: ProcessTableEntry = { kind: 'row', id: row.id, row };
const bandEntry: ProcessTableEntry = {
	kind: 'band',
	id: 'group-root',
	band: { id: 'group-root', label: 'Ungrouped Agents', rows: [row, { ...row, id: 'process-2' }] },
	isCollapsed: false,
};

const makeProps = () => ({
	theme,
	entries: [rowEntry],
	peakMemoryBytes: 4 * 1024 * 1024,
	sampledAt: 0,
	isLoading: false,
	emptyMessage: 'No running processes',
	sort: {
		sortKey: 'uptime' as const,
		direction: 'desc' as const,
		isDescending: true,
		toggleSort: vi.fn(),
		setSort: vi.fn(),
	},
	selectedId: null as string | null,
	onSelect: vi.fn(),
	onToggleBand: vi.fn(),
	onOpenDetail: vi.fn(),
	onRequestKill: vi.fn(),
	onCloseModal: vi.fn(),
});

describe('ProcessTable', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('renders the loading and empty states', () => {
		const props = makeProps();
		const { rerender } = render(<ProcessTable {...props} isLoading entries={[]} />);
		expect(screen.getByText('Loading processes...')).toBeInTheDocument();
		rerender(<ProcessTable {...props} entries={[]} />);
		expect(screen.getByText('No running processes')).toBeInTheDocument();
	});

	it('renders one row per process, with a dash for an unknown figure', () => {
		const remote: ProcessRow = {
			...row,
			id: 'process-ssh',
			hostMode: 'remote',
			modeAgent: {
				id: 'session-ssh',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r' },
			},
			process: { ...row.process, cpuPercent: undefined, memoryBytes: undefined, startTime: 1 },
		};
		render(
			<ProcessTable
				{...makeProps()}
				entries={[rowEntry, { kind: 'row', id: remote.id, row: remote }]}
			/>
		);
		expect(screen.getByText('12.3%')).toBeInTheDocument();
		expect(screen.getByText('2.0 MB')).toBeInTheDocument();
		// The agent's own mode pill, as on its Left Bar row.
		expect(screen.getByText('LOCAL')).toBeInTheDocument();
		expect(screen.getByText('REMOTE')).toBeInTheDocument();
		// CPU and memory of the SSH row, and the uptime of the row with no start time.
		expect(screen.getAllByText('-')).toHaveLength(3);
	});

	it('marks a row with no agent only when it runs on a remote', () => {
		const local: ProcessRow = { ...row, modeAgent: undefined };
		const remote: ProcessRow = { ...local, hostMode: 'remote' };
		const { rerender } = render(
			<ProcessTable {...makeProps()} entries={[{ kind: 'row', id: local.id, row: local }]} />
		);
		expect(screen.queryByText('LOCAL')).not.toBeInTheDocument();
		rerender(
			<ProcessTable {...makeProps()} entries={[{ kind: 'row', id: remote.id, row: remote }]} />
		);
		expect(screen.getByText('REMOTE')).toBeInTheDocument();
	});

	it('fills the memory meter relative to the largest process', () => {
		render(<ProcessTable {...makeProps()} />);
		expect(screen.getByTestId('cpu-meter').firstElementChild).toHaveStyle({ width: '12.34%' });
		expect(screen.getByTestId('memory-meter').firstElementChild).toHaveStyle({ width: '50%' });
	});

	it('sorts from a column header', () => {
		const props = makeProps();
		render(<ProcessTable {...props} />);
		fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
		expect(props.sort.toggleSort).toHaveBeenCalledWith('memory');
	});

	it('draws a heading with subtotals that selects and folds on click', () => {
		const props = makeProps();
		render(<ProcessTable {...props} entries={[bandEntry]} />);
		expect(screen.getByText('24.7%')).toBeInTheDocument();
		expect(screen.getByText('4.0 MB')).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /Ungrouped Agents/ }));
		expect(props.onSelect).toHaveBeenCalledWith('group-root');
		expect(props.onToggleBand).toHaveBeenCalledTimes(1);
	});

	it('indents a row only when it sits under a heading', () => {
		const props = makeProps();
		const { rerender } = render(<ProcessTable {...props} />);
		const agentCell = () => screen.getByText('My Agent').closest('td');
		expect(agentCell()).toHaveClass('pl-6');
		rerender(<ProcessTable {...props} entries={[bandEntry, rowEntry]} />);
		expect(agentCell()).toHaveClass('pl-12');
		expect(agentCell()).not.toHaveClass('pl-6');
	});

	it('selects on click and opens the detail on double-click', () => {
		const props = makeProps();
		render(<ProcessTable {...props} />);
		fireEvent.click(screen.getByText('Review'));
		expect(props.onSelect).toHaveBeenCalledWith('process-1');
		expect(props.onOpenDetail).not.toHaveBeenCalled();
		fireEvent.doubleClick(screen.getByText('Review'));
		expect(props.onOpenDetail).toHaveBeenCalledWith(row);
	});

	it('opens the detail on a single tap under a coarse pointer', () => {
		setCoarsePointer(true);
		try {
			const props = makeProps();
			render(<ProcessTable {...props} />);
			fireEvent.click(screen.getByText('Review'));
			expect(props.onOpenDetail).toHaveBeenCalledWith(row);
		} finally {
			restorePointer();
		}
	});

	it('kills and jumps without selecting the row', () => {
		const props = makeProps();
		const onNavigateToSession = vi.fn();
		render(<ProcessTable {...props} onNavigateToSession={onNavigateToSession} />);
		fireEvent.click(screen.getByTitle('Kill process'));
		expect(props.onRequestKill).toHaveBeenCalledWith('session-1-ai-tab-a', undefined);
		fireEvent.click(screen.getByTitle('Jump to tab'));
		expect(onNavigateToSession).toHaveBeenCalledWith('session-1', 'tab-a', 'ai');
		expect(props.onCloseModal).toHaveBeenCalledTimes(1);
		expect(props.onSelect).not.toHaveBeenCalled();
	});

	it('scrolls to the row when the selection changes', () => {
		const scrollSpy = vi
			.spyOn(Element.prototype, 'scrollIntoView')
			.mockImplementation(() => undefined);
		const { rerender } = render(<ProcessTable {...makeProps()} />);
		scrollSpy.mockClear();
		rerender(<ProcessTable {...makeProps()} selectedId="process-1" />);
		expect(scrollSpy).toHaveBeenCalledTimes(1);
	});
});
