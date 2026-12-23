import { describe, expect, it, vi } from 'vitest';
import { buildOmpWorkbenchCommands } from '../ompWorkbenchCommands';

const REFRESH_ID = 'omp-workbench-refresh-session';

function build(overrides: Partial<Parameters<typeof buildOmpWorkbenchCommands>[0]> = {}) {
	return buildOmpWorkbenchCommands({
		enabled: true,
		openBgJobs: vi.fn(),
		openStackSwitcher: vi.fn(),
		openSessionTree: vi.fn(),
		createScratchpad: vi.fn(),
		openImportSessions: vi.fn(),
		refreshActiveSession: vi.fn(),
		setQuickActionOpen: vi.fn(),
		shortcuts: {},
		...overrides,
	});
}

describe('buildOmpWorkbenchCommands: Refresh Session from Disk', () => {
	it('closes the palette and refreshes the active tab', () => {
		const refreshActiveSession = vi.fn();
		const setQuickActionOpen = vi.fn();
		const command = build({ refreshActiveSession, setQuickActionOpen }).find(
			(c) => c.id === REFRESH_ID
		);
		expect(command?.label).toBe('Refresh Session from Disk');
		command?.action();
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
		expect(refreshActiveSession).toHaveBeenCalledOnce();
	});

	it('is absent when the tab has no provider session, or Native Workbench is off', () => {
		expect(build({ refreshActiveSession: undefined }).map((c) => c.id)).not.toContain(REFRESH_ID);
		expect(build({ enabled: false })).toEqual([]);
	});
});
