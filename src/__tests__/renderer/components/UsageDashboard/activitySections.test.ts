import { expect, it } from 'vitest';
import { getSectionsForViewMode } from '../../../../renderer/components/UsageDashboard/UsageDashboardModal/sections';

it('steps through a Pianola section in Activity only while Pianola is switched on', () => {
	const off = getSectionsForViewMode('activity', { pianolaEnabled: false });
	const on = getSectionsForViewMode('activity', { pianolaEnabled: true });
	expect(off).not.toContain('pianola');
	expect(on.filter((id) => id !== 'pianola')).toEqual(off);
	expect(on).toContain('pianola');
});
