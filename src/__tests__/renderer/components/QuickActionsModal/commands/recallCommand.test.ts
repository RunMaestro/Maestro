import { describe, expect, it, vi } from 'vitest';
import { buildSearchCommands } from '../../../../../renderer/components/QuickActionsModal/commands/searchCommands';

function build(openRecall?: () => void, close = vi.fn()) {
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
		recallShortcut: {
			id: 'recall',
			label: 'Recall: Search All Agents',
			keys: ['Alt', 'Meta', 'Shift', 'a'],
		},
	});
}

describe('Recall palette entry', () => {
	it('is absent while the Recall Encore Feature is off', () => {
		expect(build().map((a) => a.id)).not.toContain('recall');
	});

	it('opens Recall, closes the palette, and shows its chord', () => {
		const open = vi.fn();
		const close = vi.fn();
		const entry = build(open, close).find((a) => a.id === 'recall')!;
		expect(entry.label).toBe('Recall: Search All Agents');
		expect(entry.shortcut?.keys).toEqual(['Alt', 'Meta', 'Shift', 'a']);
		entry.action();
		expect(close).toHaveBeenCalledWith(false);
		expect(open).toHaveBeenCalled();
	});
});
