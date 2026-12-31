import { describe, expect, it } from 'vitest';
import { pinMenu, type PinnedMenuInput } from '../../../renderer/utils/pinnedMenu';

const pin = (over: Partial<PinnedMenuInput> = {}) =>
	pinMenu({
		anchor: { left: 100, right: 180, top: 700, bottom: 724 },
		viewport: { width: 1000, height: 800 },
		placement: 'above',
		align: 'start',
		gap: 6,
		reserve: { width: 340, height: 350 },
		...over,
	});

describe('pinMenu', () => {
	it('holds the corner beside the pill and offers only the handles away from it', () => {
		expect(pin()).toEqual({
			corner: 'bottom-left',
			style: { left: 100, bottom: 106 },
			room: { width: 892, height: 686 },
			directions: ['n', 'e', 'ne'],
		});
		expect(
			pin({
				placement: 'below',
				align: 'end',
				anchor: { left: 820, right: 900, top: 40, bottom: 64 },
			})
		).toEqual({
			corner: 'top-right',
			style: { right: 100, top: 70 },
			room: { width: 892, height: 722 },
			directions: ['s', 'w', 'sw'],
		});
	});

	it('slides along the window edge until the reserved size fits', () => {
		const narrow = pin({ viewport: { width: 400, height: 800 } });
		expect(narrow.style.left).toBe(52);
		expect(narrow.room.width).toBe(340);

		const low = pin({ anchor: { left: 100, right: 180, top: 200, bottom: 224 } });
		expect(low.style.bottom).toBe(442);
		expect(low.room.height).toBe(350);
	});

	it('gives up height instead of covering a container it must keep clear of', () => {
		const clear = pin({
			anchor: { left: 100, right: 180, top: 200, bottom: 224 },
			keepClear: true,
		});
		expect(clear.style.bottom).toBe(606);
		expect(clear.room.height).toBe(186);
	});
});
