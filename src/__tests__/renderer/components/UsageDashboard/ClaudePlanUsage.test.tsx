/**
 * Tests for ClaudePlanUsage
 *
 * The panel is the shared `PlanUsagePanel` configured for Claude; it always
 * lists every account (the old one-account-at-a-time tab view is gone).
 *
 * Covers:
 *   - multi-row rendering with the same account-short-name derivation as the badge
 *     (incl. the `.claude` → `default` fallback)
 *   - bars render with progressbar role + accessible percentage
 *   - refresh button calls the IPC and triggers a store refresh
 *   - Cmd+R re-samples only when the panel owns the hotkey
 *   - in-flight `refreshing` flag disables the refresh button
 *   - the centered "last refreshed" footer reports the newest sample's age
 *   - the "N agents" chip is a button only when there are agents to show
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ClaudePlanUsage } from '../../../../renderer/components/UsageDashboard/ClaudePlanUsage';
import { useClaudeUsageStore } from '../../../../renderer/stores/claudeUsageStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import { selectModalData, useModalStore } from '../../../../renderer/stores/modalStore';
import { useAuthOutageStore } from '../../../../renderer/stores/authOutageStore';
import { THEMES } from '../../../../shared/themes';
import { useFooterSummaryStore } from '../../../../renderer/components/UsageDashboard/useFooterSummary';

const theme = THEMES['dracula'];

const refreshClaudeUsageSnapshotsMock = vi.fn();
const getClaudeUsageSnapshotsMock = vi.fn();
const getCustomEnvVarsMock = vi.fn();

beforeEach(() => {
	refreshClaudeUsageSnapshotsMock.mockReset().mockResolvedValue({ refreshed: 1 });
	getClaudeUsageSnapshotsMock.mockReset().mockResolvedValue({});
	getCustomEnvVarsMock.mockReset().mockResolvedValue({});

	(global as any).window = (global as any).window ?? {};
	(window as any).maestro = {
		agents: {
			getClaudeUsageSnapshots: getClaudeUsageSnapshotsMock,
			refreshClaudeUsageSnapshots: refreshClaudeUsageSnapshotsMock,
			getCustomEnvVars: getCustomEnvVarsMock,
		},
		fs: { homeDir: vi.fn().mockResolvedValue('/Users/me') },
	};
	useModalStore.getState().closeAll();
	useAuthOutageStore.setState({ outages: {} });

	useClaudeUsageStore.getState().__resetForTests();
	useSessionStore.setState({ sessions: [] } as any);
	useUIStore.setState({ hiddenQuotaAccounts: {} });
	cleanup();
	// The fixtures' reset times are in May 2026; pin "now" before them so a
	// window is not read as already reset (which draws it at 0%).
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-05-15T01:00:00.000Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

function seedSnapshots(snapshots: Record<string, any>) {
	useClaudeUsageStore.setState({ snapshots, loaded: true, refreshing: false } as any);
}

function seedSessions(configDirs: string[]) {
	// Build minimal claude-code session records that carry the requested
	// CLAUDE_CONFIG_DIR values via customEnvVars - that's all the dashboard
	// needs to enumerate them as configured accounts.
	const sessions = configDirs.map((dir, i) => ({
		id: `sess-${i}`,
		name: `sess-${i}`,
		toolType: 'claude-code',
		cwd: '/tmp',
		customEnvVars: { CLAUDE_CONFIG_DIR: dir },
	}));
	useSessionStore.setState({ sessions } as any);
}

describe('ClaudePlanUsage - configured account without snapshot', () => {
	it('renders a "hit Refresh" CTA for a session-configured account that has no snapshot yet', () => {
		// Session declares CLAUDE_CONFIG_DIR but the snapshot store is empty -
		// the list should still surface the account, and its row body
		// should guide the user to hit Refresh instead of showing nothing.
		seedSessions(['/Users/me/.claude-pending']);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-row-pending-pending')).toBeInTheDocument();
		expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
	});

	it('lists a configured-but-empty account beside an authenticated one', () => {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				authState: 'authenticated',
				session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});
		seedSessions(['/Users/me/.claude', '/Users/me/.claude-pending']);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-row-default')).toBeInTheDocument();
		expect(screen.getByTestId('claude-plan-row-pending-pending')).toBeInTheDocument();
		expect(screen.getAllByRole('progressbar')).toHaveLength(3);
	});
});

describe('ClaudePlanUsage - multi-account list', () => {
	it('lists every account, sorted by short name, with no tab bar', () => {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
			'/Users/me/.claude-gmail': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-gmail',
				session: { percent: 97, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 80, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 5, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.queryByTestId('claude-plan-account-tabs')).toBeNull();
		expect(screen.getByTestId('claude-plan-row-default')).toBeInTheDocument();
		expect(screen.getByTestId('claude-plan-row-gmail')).toBeInTheDocument();
		expect(screen.getAllByRole('progressbar')).toHaveLength(6);
	});
	it('exposes percent values via aria-valuenow on each bar', () => {
		seedSnapshots({
			'/Users/me/.claude-work': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-work',
				session: { percent: 42, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 7, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 99, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		const bars = screen.getAllByRole('progressbar');
		const values = bars.map((b) => b.getAttribute('aria-valuenow'));
		expect(values).toEqual(['42', '7', '99']);
	});
});

describe('ClaudePlanUsage - case-variant dedup', () => {
	it('collapses a case-variant CLAUDE_CONFIG_DIR onto the canonical snapshot row', () => {
		// macOS filesystem is case-insensitive: `/Users/me/.claude-opswat` (the
		// fs-discovered, snapshot-keyed spelling) and `/users/me/.claude-opswat`
		// (a lowercase path typed into a session env var) are one directory. The
		// dashboard must render a single account, not two near-identical rows.
		seedSnapshots({
			'/Users/me/.claude-opswat': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-opswat',
				authState: 'authenticated',
				session: { percent: 12, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 8, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 1, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});
		seedSessions(['/users/me/.claude-opswat']);

		render(<ClaudePlanUsage theme={theme} />);

		// Exactly one opswat account row, and it's the canonical-cased one that
		// carries the snapshot (three bars render, not a pending CTA).
		expect(screen.getAllByTestId('claude-plan-account-opswat')).toHaveLength(1);
		expect(screen.getByText('/Users/me/.claude-opswat')).toBeInTheDocument();
		expect(screen.queryByText('/users/me/.claude-opswat')).toBeNull();
		expect(screen.getAllByRole('progressbar')).toHaveLength(3);
	});
});

describe('ClaudePlanUsage - exhausted account', () => {
	// The panel an account renders once its weekly limit is gone: no reset row
	// under the idle session, and a second weekly window named after the
	// current premium tier rather than Sonnet.
	function seedExhausted(): void {
		seedSnapshots({
			'/Users/me/.claude-gmail': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-gmail',
				session: { percent: 0 },
				weekAllModels: { percent: 100, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 36, resetsAt: '2026-05-22T00:00:00.000Z', label: 'Fable' },
			},
		});
	}

	it('renders all three bars when the session window carries no reset time', () => {
		seedExhausted();

		render(<ClaudePlanUsage theme={theme} />);

		const values = screen.getAllByRole('progressbar').map((b) => b.getAttribute('aria-valuenow'));
		expect(values).toEqual(['0', '100', '36']);
		// An idle 0% window has no reset because none has started - not a parse miss.
		expect(screen.getByText('not started')).toBeInTheDocument();
		expect(screen.queryByText('reset unknown')).toBeNull();
	});

	it('still says "reset unknown" when a window with usage lost its reset time', () => {
		seedSnapshots({
			'/Users/me/.claude-gmail': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-gmail',
				session: { percent: 40 },
				weekAllModels: { percent: 100, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 36, resetsAt: '2026-05-22T00:00:00.000Z', label: 'Fable' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByText('reset unknown')).toBeInTheDocument();
		expect(screen.queryByText('not started')).toBeNull();
	});

	it('labels the second weekly window with the name the panel reported', () => {
		seedExhausted();

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByText('Week (Fable)')).toBeInTheDocument();
		expect(screen.queryByText('Week (Sonnet only)')).toBeNull();
	});

	it('falls back to the legacy label for snapshots cached before labels existed', () => {
		seedSnapshots({
			'/Users/me/.claude-gmail': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-gmail',
				session: { percent: 0, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 100, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 36, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByText('Week (Sonnet only)')).toBeInTheDocument();
	});

	// claude 2.1.317 paints no 5-hour window on /usage, so the snapshot has no
	// `session`. The row must draw the two weekly bars, not a fake 0% session.
	it('draws no session row when the snapshot carries no session window', () => {
		seedSnapshots({
			'/Users/me/.claude-gmail': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-gmail',
				weekAllModels: { percent: 18, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 0, resetsAt: '2026-05-22T00:00:00.000Z', label: 'Fable' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.queryByText('Session window')).toBeNull();
		const values = screen.getAllByRole('progressbar').map((b) => b.getAttribute('aria-valuenow'));
		expect(values).toEqual(['18', '0']);
	});
});

describe('ClaudePlanUsage - unauthenticated row', () => {
	it('renders the "run /login" CTA in place of bars when authState is unauthenticated', () => {
		seedSnapshots({
			'/Users/me/.claude-0din': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-0din',
				authState: 'unauthenticated',
				session: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekAllModels: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekSonnetOnly: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		// CTA element rendered, bars suppressed.
		expect(screen.getByTestId('claude-plan-row-0din-unauthenticated')).toBeInTheDocument();
		expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
		expect(screen.getByText(/Not logged in/i)).toBeInTheDocument();
		expect(screen.getByText(/\/login/i)).toBeInTheDocument();
	});

	it('offers a login pinned to the logged-out config dir', async () => {
		seedSnapshots({
			'/Users/me/.claude-0din': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-0din',
				authState: 'unauthenticated',
				session: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekAllModels: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekSonnetOnly: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);
		fireEvent.click(screen.getByTestId('claude-plan-row-0din-unauthenticated-login'));

		await waitFor(() => expect(selectModalData('reauth')(useModalStore.getState())).toBeDefined());
		const data = selectModalData('reauth')(useModalStore.getState())!;
		expect(data.providerKey).toBe('claude-code');
		expect(data.host?.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '/Users/me/.claude-0din' });
	});

	it('shows the CTA on the logged-out row and bars on the logged-in one', () => {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				authState: 'authenticated',
				session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
			'/Users/me/.claude-0din': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-0din',
				authState: 'unauthenticated',
				session: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekAllModels: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
				weekSonnetOnly: { percent: 0, resetsAt: '2026-05-15T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-row-0din-unauthenticated')).toBeInTheDocument();
		expect(screen.getAllByRole('progressbar')).toHaveLength(3);
	});
	it('treats missing authState as authenticated for back-compat', () => {
		// Snapshots persisted before authState existed must continue to
		// render as bars, not as the unauthenticated CTA.
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 22, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 8, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 1, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getAllByRole('progressbar')).toHaveLength(3);
		expect(screen.queryByTestId('claude-plan-row-default-unauthenticated')).toBeNull();
	});
});

describe('ClaudePlanUsage - refresh wiring', () => {
	it('calls the refresh IPC and re-pulls the store on click', async () => {
		getClaudeUsageSnapshotsMock.mockResolvedValue({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T01:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 11, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 2, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 1, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);
		fireEvent.click(screen.getByTestId('claude-plan-refresh'));

		await waitFor(() => {
			expect(refreshClaudeUsageSnapshotsMock).toHaveBeenCalledTimes(1);
			expect(getClaudeUsageSnapshotsMock).toHaveBeenCalledTimes(1);
		});

		await waitFor(() => {
			expect(screen.getByTestId('claude-plan-row-default')).toBeInTheDocument();
		});
	});

	it('re-samples on Cmd+R when the panel owns the hotkey', async () => {
		render(<ClaudePlanUsage theme={theme} refreshHotkey />);
		fireEvent.keyDown(window, { key: 'r', metaKey: true });

		await waitFor(() => {
			expect(refreshClaudeUsageSnapshotsMock).toHaveBeenCalledTimes(1);
		});
	});

	it('ignores Cmd+R when the panel does not own the hotkey', () => {
		render(<ClaudePlanUsage theme={theme} />);
		fireEvent.keyDown(window, { key: 'r', metaKey: true });

		expect(refreshClaudeUsageSnapshotsMock).not.toHaveBeenCalled();
	});

	it('ignores Cmd+Shift+R so a qualified chord is not swallowed', () => {
		render(<ClaudePlanUsage theme={theme} refreshHotkey />);
		fireEvent.keyDown(window, { key: 'R', metaKey: true, shiftKey: true });

		expect(refreshClaudeUsageSnapshotsMock).not.toHaveBeenCalled();
	});

	it('keeps sampling after the panel unmounts and fills the store in when done', async () => {
		let finishSample!: (value: unknown) => void;
		refreshClaudeUsageSnapshotsMock.mockReturnValue(
			new Promise((resolve) => {
				finishSample = resolve;
			})
		);
		getClaudeUsageSnapshotsMock.mockResolvedValue({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T01:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 11, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 2, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 1, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		const { unmount } = render(<ClaudePlanUsage theme={theme} />);
		fireEvent.click(screen.getByTestId('claude-plan-refresh'));
		await waitFor(() => expect(refreshClaudeUsageSnapshotsMock).toHaveBeenCalledTimes(1));

		// Switching dashboard tabs unmounts the panel mid-sample.
		unmount();

		// Coming back while main is still sampling shows the run as busy, and a
		// click joins it instead of starting a second sample.
		render(<ClaudePlanUsage theme={theme} />);
		const button = screen.getByTestId('claude-plan-refresh') as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.textContent).toContain('Sampling');
		fireEvent.click(button);
		expect(refreshClaudeUsageSnapshotsMock).toHaveBeenCalledTimes(1);

		finishSample({ refreshed: 1 });
		await waitFor(() => {
			expect(screen.getByTestId('claude-plan-row-default')).toBeInTheDocument();
		});
		await waitFor(() => expect(button.disabled).toBe(false));
	});

	it('disables the refresh button while a refresh is in flight', () => {
		useClaudeUsageStore.setState({
			snapshots: {},
			loaded: true,
			refreshing: true,
		} as any);

		render(<ClaudePlanUsage theme={theme} />);
		const button = screen.getByTestId('claude-plan-refresh') as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.textContent).toContain('Sampling');
	});
});

describe('ClaudePlanUsage - hide/show accounts', () => {
	function seedTwoAccounts() {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				authState: 'authenticated',
				session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
			'/Users/me/.claude-work': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude-work',
				authState: 'authenticated',
				session: { percent: 90, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 70, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 5, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});
	}

	it('hides a row, surfaces Show all, and brings it back when unhidden', () => {
		seedTwoAccounts();
		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-account-default')).toBeInTheDocument();
		expect(screen.getByTestId('claude-plan-account-work')).toBeInTheDocument();
		expect(screen.queryByTestId('claude-plan-show-all')).toBeNull();

		// Hide the default account: its row drops out, Show all (1) appears.
		fireEvent.click(screen.getByTestId('claude-plan-visibility-default'));
		expect(screen.queryByTestId('claude-plan-account-default')).toBeNull();
		expect(screen.getByTestId('claude-plan-account-work')).toBeInTheDocument();
		expect(screen.getByTestId('claude-plan-show-all')).toHaveTextContent('Show all (1)');

		// Reveal hidden: the hidden row reappears marked as hidden.
		fireEvent.click(screen.getByTestId('claude-plan-show-all'));
		expect(screen.getByTestId('claude-plan-account-default-hidden')).toBeInTheDocument();

		// Unhide from its revealed row toggle: back to visible, Show all gone.
		fireEvent.click(screen.getByTestId('claude-plan-visibility-default'));
		expect(screen.getByTestId('claude-plan-account-default')).toBeInTheDocument();
		expect(screen.queryByTestId('claude-plan-show-all')).toBeNull();
	});

	it('persists the hidden set through uiStore so it survives a remount', () => {
		seedTwoAccounts();
		const { unmount } = render(<ClaudePlanUsage theme={theme} />);

		fireEvent.click(screen.getByTestId('claude-plan-visibility-work'));
		expect(useUIStore.getState().hiddenQuotaAccounts['claude-code']).toEqual([
			'/Users/me/.claude-work',
		]);

		unmount();
		render(<ClaudePlanUsage theme={theme} />);
		expect(screen.queryByTestId('claude-plan-account-work')).toBeNull();
		expect(screen.getByTestId('claude-plan-show-all')).toHaveTextContent('Show all (1)');
	});

	it('leaves hidden accounts out of the footer totals, even while they are revealed', () => {
		const account = (key: string, percent: number) => ({
			sampledAt: '2026-05-15T00:00:00.000Z',
			configDirKey: key,
			authState: 'authenticated',
			session: { percent },
			weekAllModels: { percent },
			weekSonnetOnly: { percent },
		});
		seedSnapshots({
			'/Users/me/.claude': account('/Users/me/.claude', 30),
			'/Users/me/.claude-work': account('/Users/me/.claude-work', 90),
			'/Users/me/.claude-old': {
				...account('/Users/me/.claude-old', 0),
				authState: 'unauthenticated',
			},
		});
		const footer = () => useFooterSummaryStore.getState().summaries['anthropic-usage']?.text ?? '';
		render(<ClaudePlanUsage theme={theme} />);
		expect(footer()).toContain('3 accounts');
		expect(footer()).toContain('1 needs login');
		expect(footer()).toContain('peak window 90%');

		fireEvent.click(screen.getByTestId('claude-plan-visibility-work'));
		fireEvent.click(screen.getByTestId('claude-plan-visibility-old'));
		expect(footer()).toMatch(/^1 account\b/);
		expect(footer()).not.toContain('needs login');
		expect(footer()).toContain('peak window 30%');

		fireEvent.click(screen.getByTestId('claude-plan-show-all'));
		expect(footer()).toMatch(/^1 account\b/);
		expect(footer()).toContain('peak window 30%');
	});
});

describe('ClaudePlanUsage - stale row chip', () => {
	// The dashboard footer reports the NEWEST sample, so without a per-row marker
	// an account the last refresh skipped reads as freshly sampled beside old bars.
	const snapshotAt = (key: string, sampledAt: string) => ({
		sampledAt,
		configDirKey: key,
		authState: 'authenticated',
		session: { percent: 0 },
		weekAllModels: { percent: 100, resetsAt: '2026-05-22T00:00:00.000Z' },
		weekSonnetOnly: { percent: 87, resetsAt: '2026-05-22T00:00:00.000Z' },
	});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-05-15T02:05:00.000Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('flags only the row whose sample trails the newest by more than five minutes', () => {
		seedSnapshots({
			'/Users/me/.claude-work': snapshotAt('/Users/me/.claude-work', '2026-05-15T02:00:00.000Z'),
			'/Users/me/.claude-side': snapshotAt('/Users/me/.claude-side', '2026-05-15T00:24:00.000Z'),
			'/Users/me/.claude-near': snapshotAt('/Users/me/.claude-near', '2026-05-15T01:57:00.000Z'),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-stale-side')).toHaveTextContent('stale, read');
		expect(screen.queryByTestId('claude-plan-stale-work')).toBeNull();
		expect(screen.queryByTestId('claude-plan-stale-near')).toBeNull();
	});

	it('flags a day-old row even when no other row is newer', () => {
		// The retained-snapshot case: an account nobody runs agents against keeps
		// its row so the user can watch for the reset, and every row is equally
		// old, so nothing "trails the newest". The bars still are not current.
		seedSnapshots({
			'/Users/me/.claude-work': snapshotAt('/Users/me/.claude-work', '2026-05-13T02:00:00.000Z'),
			'/Users/me/.claude-side': snapshotAt('/Users/me/.claude-side', '2026-05-13T02:01:00.000Z'),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-stale-work')).toHaveTextContent('stale, read');
		expect(screen.getByTestId('claude-plan-stale-side')).toHaveTextContent('stale, read');
	});
});

describe('ClaudePlanUsage - agent count badge', () => {
	const snapshotFor = (key: string) => ({
		sampledAt: '2026-05-15T00:00:00.000Z',
		configDirKey: key,
		authState: 'authenticated',
		session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
		weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
		weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
	});

	it('counts the agents pointed at each account', () => {
		seedSnapshots({
			'/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work'),
			'/Users/me/.claude-side': snapshotFor('/Users/me/.claude-side'),
		});
		seedSessions([
			'/Users/me/.claude-work',
			'/Users/me/.claude-work',
			'/Users/me/.claude-work',
			'/Users/me/.claude-side',
		]);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work')).toHaveTextContent('3 agents');
		// Singular when exactly one agent uses the account.
		expect(screen.getByTestId('claude-plan-agents-side')).toHaveTextContent('1 agent');
	});

	it('ignores agents from other providers', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		useSessionStore.setState({
			sessions: [
				{
					id: 'a',
					name: 'a',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
				},
				{
					id: 'b',
					name: 'b',
					toolType: 'codex',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
				},
			],
		} as any);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work')).toHaveTextContent('1 agent');
	});

	it('does not count an agent that bills an API key against the plan', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		useSessionStore.setState({
			sessions: [
				{
					id: 'a',
					name: 'a',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
				},
				{
					// Same dir, but the key outranks its login: these turns bill the key.
					id: 'b',
					name: 'b',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: {
						CLAUDE_CONFIG_DIR: '/Users/me/.claude-work',
						ANTHROPIC_API_KEY: 'sk-ant-test',
					},
				},
			],
		} as any);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work')).toHaveTextContent('1 agent');
	});

	it('shows zero for a cached account no agent uses any more', () => {
		seedSnapshots({ '/Users/me/.claude-stale': snapshotFor('/Users/me/.claude-stale') });

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-stale')).toHaveTextContent('0 agents');
	});

	it('shows the count on an account that has no snapshot yet', () => {
		seedSessions(['/Users/me/.claude-pending', '/Users/me/.claude-pending']);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-row-pending-pending')).toBeInTheDocument();
		expect(screen.getByTestId('claude-plan-agents-pending')).toHaveTextContent('2 agents');
	});

	// An SSH-remote agent's config dir is a path on the REMOTE host, holding that
	// host's own login, so it is not on the local account these bars measure
	// whatever the directory is called. The Agents grid files it under its own
	// `account @ host` profile instead.
	it('does not count SSH-remote agents against the local account', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		useSessionStore.setState({
			sessions: [
				{
					id: 'local',
					name: 'local',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
				},
				{
					id: 'remote',
					name: 'remote',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
					sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
				},
			],
		} as any);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work')).toHaveTextContent('1 agent');
	});

	it('shows zero when every agent on the dir runs over SSH', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		useSessionStore.setState({
			sessions: [
				{
					id: 'remote',
					name: 'remote',
					toolType: 'claude-code',
					cwd: '/tmp',
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' },
					sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
				},
			],
		} as any);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work')).toHaveTextContent('0 agents');
	});

	it('hands the account back when the chip is clicked, so the grid can filter to it', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		seedSessions(['/Users/me/.claude-work']);
		const onShowAccountAgents = vi.fn();

		render(<ClaudePlanUsage theme={theme} onShowAccountAgents={onShowAccountAgents} />);

		fireEvent.click(screen.getByTestId('claude-plan-agents-work'));

		expect(onShowAccountAgents).toHaveBeenCalledWith('/Users/me/.claude-work');
	});

	it('leaves the chip inert for an account no agent uses', () => {
		// A button that lands on an empty grid answers nothing.
		seedSnapshots({ '/Users/me/.claude-stale': snapshotFor('/Users/me/.claude-stale') });

		render(<ClaudePlanUsage theme={theme} onShowAccountAgents={vi.fn()} />);

		expect(screen.getByTestId('claude-plan-agents-stale').tagName).toBe('SPAN');
	});

	it('stays a label when no handler is given', () => {
		seedSnapshots({ '/Users/me/.claude-work': snapshotFor('/Users/me/.claude-work') });
		seedSessions(['/Users/me/.claude-work']);

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-agents-work').tagName).toBe('SPAN');
	});
});

describe('ClaudePlanUsage - account identity', () => {
	const identifiedSnapshot = (key: string, identity: Record<string, string>) => ({
		sampledAt: '2026-05-15T00:00:00.000Z',
		configDirKey: key,
		authState: 'authenticated',
		session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
		weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
		weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
		...identity,
	});

	it('prints the login email beside the config-dir pill', () => {
		// The pill names the DIRECTORY; only the email says which Anthropic
		// account the numbers belong to.
		seedSnapshots({
			'/Users/me/.claude-gmail': identifiedSnapshot('/Users/me/.claude-gmail', {
				accountEmail: 'someone@smashlabs.com',
			}),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-email-gmail')).toHaveTextContent(
			'someone@smashlabs.com'
		);
	});

	it('omits the email chip for a snapshot cached before the field existed', () => {
		seedSnapshots({
			'/Users/me/.claude-legacy': identifiedSnapshot('/Users/me/.claude-legacy', {}),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.queryByTestId('claude-plan-email-legacy')).toBeNull();
	});

	it('flags two config dirs that share one Anthropic account', () => {
		// The bug this whole feature exists for: identical bars under two
		// different directory names read as the sampler double-reporting one
		// account, when in fact both dirs are logged into the same account.
		seedSnapshots({
			'/Users/me/.claude-gmail': identifiedSnapshot('/Users/me/.claude-gmail', {
				accountEmail: 'p@smashlabs.com',
				accountUuid: 'shared-uuid',
			}),
			'/Users/me/.claude-smash': identifiedSnapshot('/Users/me/.claude-smash', {
				accountEmail: 'p@smashlabs.com',
				accountUuid: 'shared-uuid',
			}),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.getByTestId('claude-plan-shared-gmail')).toHaveTextContent('shared with smash');
		expect(screen.getByTestId('claude-plan-shared-smash')).toHaveTextContent('shared with gmail');
	});

	it('does not flag accounts that are genuinely distinct', () => {
		seedSnapshots({
			'/Users/me/.claude-gmail': identifiedSnapshot('/Users/me/.claude-gmail', {
				accountEmail: 'a@example.com',
				accountUuid: 'uuid-a',
			}),
			'/Users/me/.claude-banaco': identifiedSnapshot('/Users/me/.claude-banaco', {
				accountEmail: 'b@example.com',
				accountUuid: 'uuid-b',
			}),
		});

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.queryByTestId('claude-plan-shared-gmail')).toBeNull();
		expect(screen.queryByTestId('claude-plan-shared-banaco')).toBeNull();
	});
});

describe('ClaudePlanUsage - sample age', () => {
	// The dashboard footer already prints "sampled Nm ago" for this tab, so the
	// panel must NOT repeat it: two copies of the same age drift apart the moment
	// one of them re-renders and the other does not.
	it('leaves the sample age to the dashboard footer', () => {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T06:35:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 50, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 30, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 10, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);
		expect(screen.queryByTestId('claude-plan-last-refreshed')).toBeNull();
		expect(screen.queryByText(/Last refreshed/)).toBeNull();
	});
});

describe('ClaudePlanUsage - narrow rows', () => {
	// A 176px label, a 192px `whitespace-nowrap` reset caption and 32px of gaps
	// is 400px of fixed width before the bar gets any, so on a 390px phone the
	// bar - the one number this panel exists to show - was squeezed to nothing.
	// The row wraps below `sm`: label and caption share the first line, the bar
	// takes the whole of a second one.
	it('lets the bar take its own full-width line below the sm breakpoint', () => {
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-15T00:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				session: { percent: 42, resetsAt: '2026-05-15T05:00:00.000Z' },
				weekAllModels: { percent: 7, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 99, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		const bar = screen.getAllByRole('progressbar')[0];
		expect(bar).toHaveClass('w-full', 'order-last');
		// ...and goes back to sharing the row from `sm` up.
		expect(bar).toHaveClass('sm:w-auto', 'sm:flex-1', 'sm:order-none');
		expect(bar.parentElement).toHaveClass('flex-wrap', 'sm:flex-nowrap');
	});
});

describe('ClaudePlanUsage - window whose reset has passed', () => {
	it('draws the window at 0% awaiting a sample, and the footer peak ignores it', () => {
		// "now" is 2026-05-15T01:00Z; the session window reset at 00:30Z.
		seedSnapshots({
			'/Users/me/.claude': {
				sampledAt: '2026-05-14T20:00:00.000Z',
				configDirKey: '/Users/me/.claude',
				authState: 'authenticated',
				session: { percent: 96, resetsAt: '2026-05-15T00:30:00.000Z' },
				weekAllModels: { percent: 40, resetsAt: '2026-05-22T00:00:00.000Z' },
				weekSonnetOnly: { percent: 12, resetsAt: '2026-05-22T00:00:00.000Z' },
			},
		});

		render(<ClaudePlanUsage theme={theme} />);

		const values = screen.getAllByRole('progressbar').map((b) => b.getAttribute('aria-valuenow'));
		expect(values).toEqual(['0', '40', '12']);
		expect(screen.getByText('reset, awaiting sample')).toBeInTheDocument();
		expect(useFooterSummaryStore.getState().summaries['anthropic-usage']?.text).toContain(
			'peak window 40%'
		);
	});
});

describe('ClaudePlanUsage - reset grants', () => {
	const ACCOUNT = '/Users/me/.claude';
	const baseSnapshot = {
		sampledAt: '2026-05-15T00:00:00.000Z',
		configDirKey: ACCOUNT,
		weekAllModels: { percent: 60, resetsAt: '2026-05-22T00:00:00.000Z' },
		weekSonnetOnly: { percent: 0, resetsAt: '2026-05-22T00:00:00.000Z' },
	};
	const grant = (overrides: Record<string, unknown> = {}) => ({
		id: 'full-reset',
		label: 'One full limit reset',
		resetsTotal: 1,
		resetsLeft: 1,
		clears: ['seven_day'],
		paused: false,
		usableNow: true,
		useRequiresLimit: false,
		percentUsed: { seven_day: 60 },
		type: 'full',
		givesBackWeekly: false,
		...overrides,
	});
	let getClaudeResetGrantsMock: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		const { useClaudeResetGrantsStore } =
			await import('../../../../renderer/stores/claudeResetGrantsStore');
		useClaudeResetGrantsStore.getState().__resetForTests();
		getClaudeResetGrantsMock = vi.fn().mockResolvedValue({
			ok: true,
			detail: { eligible: true, atLimit: false, grants: [grant()] },
		});
		(window as any).maestro.agents.getClaudeResetGrants = getClaudeResetGrantsMock;
	});

	it('draws nothing for a probe sample, which carries no grant count', () => {
		seedSnapshots({ [ACCOUNT]: baseSnapshot });

		render(<ClaudePlanUsage theme={theme} />);

		expect(screen.queryByTestId('claude-plan-default-reset-credits')).toBeNull();
		expect(getClaudeResetGrantsMock).not.toHaveBeenCalled();
	});

	it('reads the list when the snapshot reports grants, and confirms before a claim', async () => {
		seedSnapshots({
			[ACCOUNT]: { ...baseSnapshot, source: 'api', resetGrants: { available: 1, usableNow: 1 } },
		});

		render(<ClaudePlanUsage theme={theme} />);

		const redeem = await screen.findByTestId('claude-plan-default-reset-credit-redeem-full-reset');
		expect(getClaudeResetGrantsMock).toHaveBeenCalledWith(ACCOUNT);
		expect(screen.getByText('One full limit reset')).toBeInTheDocument();

		fireEvent.click(redeem);
		expect(useModalStore.getState().isOpen('confirm')).toBe(true);
	});

	it('disables the button on a grant that needs the account at a limit', async () => {
		getClaudeResetGrantsMock.mockResolvedValue({
			ok: true,
			detail: {
				eligible: true,
				atLimit: false,
				grants: [grant({ usableNow: false, useRequiresLimit: true })],
			},
		});
		seedSnapshots({
			[ACCOUNT]: { ...baseSnapshot, source: 'api', resetGrants: { available: 1, usableNow: 0 } },
		});

		render(<ClaudePlanUsage theme={theme} />);

		const redeem = await screen.findByTestId('claude-plan-default-reset-credit-redeem-full-reset');
		expect(redeem).toBeDisabled();
		expect(redeem.getAttribute('title')).toContain('reaches a limit');
	});
});
