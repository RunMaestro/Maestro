/**
 * ComposerSendColumn: which press on Send sends and which opens the Send menu.
 *
 * A mouse click opens the menu when the surface's `shouldOpen` says so. A
 * finger's tap always sends (on a tablet it is the only way to send), and a
 * long-press opens the menu, the touch twin of right-click.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ComposerSendColumn } from '../../../../renderer/components/ChatComposer/ComposerSendColumn';
import { mockTheme } from '../../../helpers/mockTheme';
import { restorePointer, setCoarsePointer } from '../../../helpers/mockPointer';
import { resetPointerTypeTrackingForTests } from '../../../../renderer/utils/touch';

function renderColumn(opts: { shouldOpen?: boolean; sendDisabled?: boolean } = {}) {
	const onSend = vi.fn();
	const shouldOpen = vi.fn(() => opts.shouldOpen ?? true);
	render(
		<ComposerSendColumn
			theme={mockTheme}
			onSend={onSend}
			sendTitle="Send message"
			sendDisabled={opts.sendDisabled}
			sendMenu={{
				available: true,
				shouldOpen,
				render: () => <div data-testid="send-menu" />,
			}}
		/>
	);
	return { onSend, shouldOpen, send: screen.getByTitle('Send message') };
}

const menuOpen = () => screen.queryByTestId('send-menu') !== null;

function longPress(el: HTMLElement) {
	fireEvent.pointerDown(el, { pointerType: 'touch' });
	fireEvent.touchStart(el, { touches: [{ clientX: 10, clientY: 10 }] });
	act(() => {
		vi.advanceTimersByTime(600);
	});
	fireEvent.touchEnd(el);
}

describe('ComposerSendColumn send press', () => {
	beforeEach(() => {
		resetPointerTypeTrackingForTests();
	});

	afterEach(() => {
		restorePointer();
		resetPointerTypeTrackingForTests();
		vi.useRealTimers();
	});

	it('a mouse click opens the menu while the surface asks for it', () => {
		setCoarsePointer(false);
		const { onSend, send } = renderColumn({ shouldOpen: true });
		fireEvent.click(send);
		expect(menuOpen()).toBe(true);
		expect(onSend).not.toHaveBeenCalled();
	});

	it('a tap on a touch screen sends at once, even while the surface asks for the menu', () => {
		setCoarsePointer(true);
		const { onSend, shouldOpen, send } = renderColumn({ shouldOpen: true });
		fireEvent.click(send);
		expect(onSend).toHaveBeenCalledTimes(1);
		expect(shouldOpen).not.toHaveBeenCalled();
		expect(menuOpen()).toBe(false);
	});

	it('judges each click by the pointer that made it (iPad with a trackpad)', () => {
		setCoarsePointer(true);
		const { onSend, send } = renderColumn({ shouldOpen: true });
		// The trackpad's click: a mouse pointer on a device whose primary pointer is coarse.
		fireEvent.pointerDown(send, { pointerType: 'mouse' });
		fireEvent.click(send);
		expect(menuOpen()).toBe(true);
		expect(onSend).not.toHaveBeenCalled();
	});

	it('a long-press opens the menu, and the click a lifted finger may synthesize keeps it open', () => {
		vi.useFakeTimers();
		setCoarsePointer(true);
		const { onSend, send } = renderColumn({ shouldOpen: false });
		longPress(send);
		expect(menuOpen()).toBe(true);
		fireEvent.click(send);
		expect(menuOpen()).toBe(true);
		expect(onSend).not.toHaveBeenCalled();

		// The next tap is a fresh press: it closes the menu rather than being swallowed.
		fireEvent.pointerDown(send, { pointerType: 'touch' });
		fireEvent.click(send);
		expect(menuOpen()).toBe(false);
	});

	it('a long-press on a disabled Send opens nothing', () => {
		vi.useFakeTimers();
		setCoarsePointer(true);
		const { send } = renderColumn({ sendDisabled: true });
		longPress(send);
		expect(menuOpen()).toBe(false);
	});
});
