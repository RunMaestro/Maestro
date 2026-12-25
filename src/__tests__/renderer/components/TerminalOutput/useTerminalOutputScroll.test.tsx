import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTerminalOutputScroll } from '../../../../renderer/components/TerminalOutput/hooks/useTerminalOutputScroll';

/** A scroll box that clamps its offset the way a browser does, and stays quiet about it. */
function scrollBox(scrollHeight: number, clientHeight: number) {
	const box = document.createElement('div');
	let height = scrollHeight;
	let top = 0;
	const max = () => Math.max(0, height - clientHeight);
	Object.defineProperties(box, {
		clientHeight: { value: clientHeight },
		scrollHeight: { get: () => height },
		scrollTop: { get: () => top, set: (value: number) => (top = Math.min(value, max())) },
	});
	box.scrollTo = ((options: ScrollToOptions) => (box.scrollTop = options.top ?? 0)) as never;
	return {
		box,
		resizeTo(value: number) {
			height = value;
			top = Math.min(top, max());
		},
	};
}

function openThread(scrollHeight: number, clientHeight: number) {
	const { box, resizeTo } = scrollBox(scrollHeight, clientHeight);
	const onAtBottomChange = vi.fn();
	const onScrollPositionChange = vi.fn();
	const { result } = renderHook(() =>
		useTerminalOutputScroll({
			scrollContainerRef: { current: box },
			sessionId: 's1',
			activeTabId: 't1',
			filteredLogsLength: 10,
			lastLogId: 'l10',
			onAtBottomChange,
			onScrollPositionChange,
		} as Parameters<typeof useTerminalOutputScroll>[0])
	);
	// The first jump to the end, and the guard it holds for its own scroll event.
	act(() => void vi.advanceTimersByTime(1000));
	return { box, resizeTo, result, onAtBottomChange, onScrollPositionChange };
}

describe('a thread nobody has scrolled stays at its end', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('when a reflow makes the content shorter and then longer', async () => {
		const thread = openThread(737, 693);
		expect(thread.box.scrollTop).toBe(44);

		// The window gets wider: everything fits, the browser moves the offset to
		// 0, and its scroll event arrives only after the content has grown.
		thread.resizeTo(680);
		thread.resizeTo(987);
		act(() => {
			thread.result.current.handleScroll();
			vi.advanceTimersByTime(1000);
		});
		expect(thread.result.current.autoScrollPaused).toBe(false);
		expect(thread.onAtBottomChange).not.toHaveBeenCalled();
		expect(thread.onScrollPositionChange).not.toHaveBeenCalled();

		await act(async () => {
			thread.box.append(document.createElement('p'));
			await Promise.resolve();
			vi.advanceTimersByTime(1000);
		});
		expect(thread.box.scrollTop).toBe(987 - 693);
	});

	it('but not once the user has scrolled, even while the content still changes size', async () => {
		const thread = openThread(2000, 700);
		act(() => {
			thread.result.current.noteUserScrollInput({ type: 'wheel' } as React.SyntheticEvent);
			thread.resizeTo(2400);
			thread.box.scrollTop = 600;
			thread.result.current.handleScroll();
			vi.advanceTimersByTime(1000);
		});
		expect(thread.onAtBottomChange).toHaveBeenCalledWith(false);

		await act(async () => {
			thread.resizeTo(3000);
			thread.box.append(document.createElement('p'));
			await Promise.resolve();
			vi.advanceTimersByTime(1000);
		});
		expect(thread.box.scrollTop).toBe(600);
	});

	it('nor when the app itself goes to an earlier message', () => {
		const thread = openThread(2000, 700);
		act(() => {
			thread.box.scrollTop = 200;
			thread.result.current.handleScroll();
			vi.advanceTimersByTime(1000);
		});
		expect(thread.result.current.autoScrollPaused).toBe(true);
		expect(thread.onAtBottomChange).toHaveBeenCalledWith(false);
	});
});
