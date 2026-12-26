import { describe, expect, it } from 'vitest';
import type { QuickAction } from '../../../renderer/components/QuickActionsModal/types';
import { filterAndSortQuickActions } from '../../../renderer/components/QuickActionsModal/utils/quickActionSorting';

const row = (id: string, label: string, recentAt?: number): QuickAction => ({
	id,
	label,
	action: () => {},
	...(recentAt === undefined ? {} : { recentAt }),
});
const actions = [
	row('about', 'About Maestro'),
	row('closeAllTabs', 'Close All Tabs'),
	row('newThread', 'New Thread'),
	row('jump-old', 'Export invoices', 10),
	row('jump-new', 'Rotate keys', 20),
	row('exportAgent', 'Export Agent: Billing'),
];
const order = (query: string, studio: boolean) =>
	filterAndSortQuickActions(actions, query, 'main', studio).map((a) => a.id);

describe('palette order in Studio', () => {
	it('opens on recent threads, then likely actions, with closing ones last', () => {
		expect(order('', true)).toEqual([
			'jump-new',
			'jump-old',
			'newThread',
			'about',
			'exportAgent',
			'closeAllTabs',
		]);
	});

	it('puts a thread the query names before the commands it also matches', () => {
		expect(order('export', true)[0]).toBe('jump-old');
	});

	it('keeps the Classic order when Studio is off', () => {
		expect(order('', false)[0]).toBe('about');
	});
});
