import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	HEADING_LAND_TIMEOUT_MS,
	HEADING_SETTLE_MS,
	usePendingHeadingScroll,
	type PendingHeadingScrollOptions,
} from '../../../../renderer/components/FilePreview/usePendingHeadingScroll';

let resize: (() => void) | undefined;
const disconnect = vi.fn();

function setup(overrides: Partial<PendingHeadingScrollOptions> = {}) {
	const pane = document.createElement('div');
	const scrollToHeading = vi.fn().mockReturnValue(true);
	const onConsumed = vi.fn();
	const props: PendingHeadingScrollOptions = {
		heading: 'setup',
		path: '/p/a.md',
		isMarkdown: true,
		scrollToHeading,
		paneRef: { current: pane },
		documentRef: { current: document.createElement('div') },
		onConsumed,
		...overrides,
	};
	const view = renderHook((p: PendingHeadingScrollOptions) => usePendingHeadingScroll(p), {
		initialProps: props,
	});
	return { ...view, props, pane, scrollToHeading, onConsumed };
}

describe('usePendingHeadingScroll', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		disconnect.mockClear();
		resize = undefined;
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(callback: () => void) {
					resize = callback;
				}
				observe() {}
				disconnect = disconnect;
			}
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('does nothing without a pending heading', () => {
		const { scrollToHeading, onConsumed } = setup({ heading: undefined });
		expect(scrollToHeading).not.toHaveBeenCalled();
		expect(onConsumed).not.toHaveBeenCalled();
	});

	it('scrolls and consumes the request once', () => {
		const { scrollToHeading, onConsumed } = setup();
		expect(scrollToHeading).toHaveBeenCalledWith('setup');
		expect(onConsumed).toHaveBeenCalledTimes(1);
	});

	it('retries until the document has rendered', () => {
		const scrollToHeading = vi.fn().mockReturnValue(false);
		const { onConsumed } = setup({ scrollToHeading });
		vi.advanceTimersByTime(50);
		expect(onConsumed).not.toHaveBeenCalled();
		scrollToHeading.mockReturnValue(true);
		vi.advanceTimersByTime(50);
		expect(onConsumed).toHaveBeenCalledTimes(1);
	});

	it('keeps the heading in place while late content grows, after the request is cleared', () => {
		const { rerender, props, scrollToHeading } = setup();
		rerender({ ...props, heading: undefined });
		resize?.();
		expect(scrollToHeading).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(HEADING_SETTLE_MS);
		expect(disconnect).toHaveBeenCalled();
	});

	it('stops holding the view when the user scrolls', () => {
		const { pane } = setup();
		pane.dispatchEvent(new Event('wheel'));
		expect(disconnect).toHaveBeenCalled();
	});

	it('gives up on a heading that never appears, and does not stay stuck', () => {
		const scrollToHeading = vi.fn().mockReturnValue(false);
		const { onConsumed } = setup({ scrollToHeading });
		vi.advanceTimersByTime(HEADING_LAND_TIMEOUT_MS);
		expect(onConsumed).toHaveBeenCalledTimes(1);
		const attempts = scrollToHeading.mock.calls.length;
		vi.advanceTimersByTime(1000);
		expect(scrollToHeading).toHaveBeenCalledTimes(attempts);
	});

	it('leaves the request pending when the file goes away before it lands', () => {
		const { unmount, onConsumed } = setup({ scrollToHeading: vi.fn().mockReturnValue(false) });
		unmount();
		vi.advanceTimersByTime(HEADING_LAND_TIMEOUT_MS);
		expect(onConsumed).not.toHaveBeenCalled();
	});

	it('drops the request for a file with no headings', () => {
		const { scrollToHeading, onConsumed } = setup({ isMarkdown: false });
		expect(scrollToHeading).not.toHaveBeenCalled();
		expect(onConsumed).toHaveBeenCalledTimes(1);
	});
});
