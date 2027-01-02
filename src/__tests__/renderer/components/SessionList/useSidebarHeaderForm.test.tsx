/**
 * The Left Bar header gives up its labels in a fixed order, MAESTRO goes
 * last, and only then the trophy. jsdom has no layout, so the row's widths come from the form it is
 * showing, the way a browser would report them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { useSidebarHeaderForm } from '../../../../renderer/components/SessionList/useSidebarHeaderForm';

const ICONS = 80;
const TROPHY = 20;
const WORDMARK = 100;
const FILENAME = 80;

let available = 0;
let resize: () => void = () => {};

function Header({ live }: { live: boolean }) {
	const rowRef = useRef<HTMLDivElement>(null);
	const form = useSidebarHeaderForm(rowRef, String(live));
	return (
		<div ref={rowRef} data-testid="row">
			{form.trophy && <i data-width={TROPHY}>🏆</i>}
			{form.wordmark && <i data-width={WORDMARK}>MAESTRO</i>}
			{form.nowPlayingLabel && <i data-width={FILENAME}>song</i>}
			{form.liveLabel && <i data-width={live ? 30 : 50}>{live ? 'LIVE' : 'OFFLINE'}</i>}
		</div>
	);
}

describe('useSidebarHeaderForm', () => {
	beforeEach(() => {
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(callback: () => void) {
					resize = callback;
				}
				observe() {}
				disconnect() {}
			}
		);
		vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => available);
		vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
			this: HTMLElement
		) {
			const labels = [...this.querySelectorAll<HTMLElement>('[data-width]')];
			const wanted = labels.reduce((sum, label) => sum + Number(label.dataset.width), ICONS);
			return Math.max(wanted, available);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	const LADDER: [number, string][] = [
		[330, '🏆MAESTROsongOFFLINE'],
		[329, '🏆MAESTROOFFLINE'],
		[250, '🏆MAESTROOFFLINE'],
		[249, '🏆MAESTRO'],
		[200, '🏆MAESTRO'],
		[199, '🏆OFFLINE'],
		[149, '🏆'],
		[100, '🏆'],
		[99, ''],
	];

	it('drops the filename, then the LIVE text, then the wordmark, then the trophy, and restores them in reverse', () => {
		available = 400;
		const { getByTestId } = render(<Header live={false} />);
		for (const [width, shown] of [...LADDER, ...[...LADDER].reverse()]) {
			available = width;
			act(() => resize());
			expect(getByTestId('row').textContent, `at ${width}px`).toBe(shown);
		}
	});

	it('measures again when the shorter LIVE text replaces OFFLINE', () => {
		available = 230;
		const { getByTestId, rerender } = render(<Header live={false} />);
		expect(getByTestId('row').textContent).toBe('🏆MAESTRO');
		rerender(<Header live />);
		expect(getByTestId('row').textContent).toBe('🏆MAESTROLIVE');
	});
});
