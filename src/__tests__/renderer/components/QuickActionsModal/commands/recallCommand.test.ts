import { describe, expect, it, vi } from 'vitest';
import { buildSearchCommands } from '../../../../../renderer/components/QuickActionsModal/commands/searchCommands';

function build(openRecall: () => void = vi.fn(), close = vi.fn()) {
	return buildSearchCommands({
		setQuickActionOpen: close,
		setLeftSidebarOpen: vi.fn(),
		setRightPanelOpen: vi.fn(),
		setActiveRightTab: vi.fn(),
		setActiveFocus: vi.fn(),
		setSessionFilterOpen: vi.fn(),
		setOutputSearchOpen: vi.fn(),
		setFileTreeFilterOpen: vi.fn(),
		setHistorySearchFilterOpen: vi.fn(),
		openRecall,
		recallShortcut: { id: 'recall', label: 'Search', keys: ['Alt', 'Meta', 'f'] },
	});
}

describe('Search palette entry (modal id recall)', () => {
	it('is always present: Search is built in, not an Encore Feature', () => {
		expect(build().map((a) => a.id)).toContain('recall');
	});

	it('no longer offers the retired per-agent cross-tab search', () => {
		expect(build().map((a) => a.id)).not.toContain('searchAllTabs');
	});

	it('is labeled Search, opens it, closes the palette, and shows Opt+Cmd+F', () => {
		const open = vi.fn();
		const close = vi.fn();
		const entry = build(open, close).find((a) => a.id === 'recall')!;
		expect(entry.label).toBe('Search');
		expect(entry.shortcut?.keys).toEqual(['Alt', 'Meta', 'f']);
		entry.action();
		expect(close).toHaveBeenCalledWith(false);
		expect(open).toHaveBeenCalled();
	});
});
