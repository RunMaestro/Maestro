import { describe, expect, it, vi } from 'vitest';
import { buildCurtainsCommands } from '../curtainsCommands';

describe('buildCurtainsCommands', () => {
	it('closes the palette, then the curtains', () => {
		const order: string[] = [];
		const [command] = buildCurtainsCommands({
			closeCurtains: () => order.push('curtains'),
			setQuickActionOpen: (open) => order.push(`palette:${open}`),
		});
		expect(command.label).toBe('Curtains');
		command.action();
		expect(order).toEqual(['palette:false', 'curtains']);
	});

	it('shows the chord only once the user binds one', () => {
		const unbound = buildCurtainsCommands({
			closeCurtains: vi.fn(),
			setQuickActionOpen: vi.fn(),
			shortcut: { id: 'curtains', label: 'Curtains', keys: [] },
		});
		expect(unbound[0].shortcut).toBeUndefined();

		const bound = buildCurtainsCommands({
			closeCurtains: vi.fn(),
			setQuickActionOpen: vi.fn(),
			shortcut: { id: 'curtains', label: 'Curtains', keys: ['Meta', 'Shift', 'c'] },
		});
		expect(bound[0].shortcut?.keys).toEqual(['Meta', 'Shift', 'c']);
	});
});
