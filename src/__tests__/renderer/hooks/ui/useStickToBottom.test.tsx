import { act, render } from '@testing-library/react';
import { useCallback } from 'react';
import { describe, expect, it } from 'vitest';
import {
	useStickToBottomState,
	type StickToBottomState,
} from '../../../../renderer/hooks/ui/useStickToBottom';

/**
 * jsdom does no layout, so the box's geometry is set by hand: `scrollHeight`
 * is the content's height and `clientHeight` the box's, and `scrollTop` is a
 * plain writable number the hook (or the "user") moves.
 */
interface FakeGeometry {
	scrollHeight: number;
	clientHeight: number;
}

function withGeometry(node: HTMLDivElement, geometry: FakeGeometry): void {
	Object.defineProperty(node, 'scrollHeight', {
		configurable: true,
		get: () => geometry.scrollHeight,
	});
	Object.defineProperty(node, 'clientHeight', {
		configurable: true,
		get: () => geometry.clientHeight,
	});
	// A stored value, not jsdom's own scrollTop, so what the hook writes reads back.
	let scrollTop = 0;
	Object.defineProperty(node, 'scrollTop', {
		configurable: true,
		get: () => scrollTop,
		set: (value: number) => {
			scrollTop = value;
		},
	});
}

function setup(initial: { contentKey: string; itemCount: number }) {
	const geometry: FakeGeometry = { scrollHeight: 1000, clientHeight: 200 };
	let state!: StickToBottomState<HTMLDivElement>;
	let box: HTMLDivElement | null = null;

	function Harness({ contentKey, itemCount }: { contentKey: string; itemCount: number }) {
		state = useStickToBottomState<HTMLDivElement>(contentKey, { itemCount });
		const { ref } = state;
		// Stable, like the hook's own ref: a fresh callback each render would
		// detach and re-attach the box, which re-pins it.
		const attach = useCallback(
			(node: HTMLDivElement | null) => {
				if (node) {
					withGeometry(node, geometry);
					box = node;
				}
				ref(node);
			},
			[ref]
		);
		return <div ref={attach} />;
	}

	const view = render(<Harness {...initial} />);
	return {
		get state() {
			return state;
		},
		get box() {
			return box as HTMLDivElement;
		},
		geometry,
		/** New content arrives: the box grows and the key changes. */
		grow(next: { contentKey: string; itemCount: number }, by = 300) {
			geometry.scrollHeight += by;
			view.rerender(<Harness {...next} />);
		},
		/** The user scrolls the box to `top`. */
		scrollTo(top: number) {
			act(() => {
				(box as HTMLDivElement).scrollTop = top;
				(box as HTMLDivElement).dispatchEvent(new Event('scroll'));
			});
		},
	};
}

describe('useStickToBottomState', () => {
	it('follows new content while the reader is at the bottom, with nothing marked new', () => {
		const t = setup({ contentKey: 'a', itemCount: 1 });
		expect(t.box.scrollTop).toBe(1000);
		t.grow({ contentKey: 'b', itemCount: 2 });
		expect(t.box.scrollTop).toBe(1300);
		expect(t.state.isAtBottom).toBe(true);
		expect(t.state.hasNewContent).toBe(false);
		expect(t.state.newItemCount).toBe(0);
	});

	it('stops following once the reader scrolls up, and counts what arrives below them', () => {
		const t = setup({ contentKey: 'a', itemCount: 1 });
		t.scrollTo(100);
		expect(t.state.isAtBottom).toBe(false);
		expect(t.state.hasNewContent).toBe(false);

		t.grow({ contentKey: 'b', itemCount: 3 });
		expect(t.box.scrollTop).toBe(100);
		expect(t.state.hasNewContent).toBe(true);
		expect(t.state.newItemCount).toBe(2);

		// A reply growing in place is new content, but not a new message.
		t.grow({ contentKey: 'c', itemCount: 3 });
		expect(t.state.hasNewContent).toBe(true);
		expect(t.state.newItemCount).toBe(2);
	});

	it('scrollToBottom jumps to the newest content, clears the news, and follows again', () => {
		const t = setup({ contentKey: 'a', itemCount: 1 });
		t.scrollTo(100);
		t.grow({ contentKey: 'b', itemCount: 2 });

		act(() => t.state.scrollToBottom());
		expect(t.box.scrollTop).toBe(t.geometry.scrollHeight);
		expect(t.state.isAtBottom).toBe(true);
		expect(t.state.hasNewContent).toBe(false);
		expect(t.state.newItemCount).toBe(0);

		t.grow({ contentKey: 'c', itemCount: 3 });
		expect(t.box.scrollTop).toBe(t.geometry.scrollHeight);
	});

	it('clears the news when the reader scrolls back down on their own', () => {
		const t = setup({ contentKey: 'a', itemCount: 1 });
		t.scrollTo(100);
		t.grow({ contentKey: 'b', itemCount: 2 });
		t.scrollTo(t.geometry.scrollHeight - t.geometry.clientHeight);
		expect(t.state.isAtBottom).toBe(true);
		expect(t.state.hasNewContent).toBe(false);
		expect(t.state.newItemCount).toBe(0);
	});

	it('follows again when the content shrinks to fit, which fires no scroll event', () => {
		const t = setup({ contentKey: 'a', itemCount: 4 });
		t.scrollTo(100);
		t.grow({ contentKey: 'b', itemCount: 1 }, -900);
		expect(t.state.isAtBottom).toBe(true);
		expect(t.state.hasNewContent).toBe(false);
	});

	it('a box that mounts again starts back at its newest content', () => {
		const geometry: FakeGeometry = { scrollHeight: 1000, clientHeight: 200 };
		let state!: StickToBottomState<HTMLDivElement>;
		const box: { current: HTMLDivElement | null } = { current: null };

		// Quick Chat's conversation hides behind a picker and comes back.
		function Harness({ shown, itemCount }: { shown: boolean; itemCount: number }) {
			state = useStickToBottomState<HTMLDivElement>(`k${itemCount}`, { itemCount });
			const { ref } = state;
			const attach = useCallback(
				(node: HTMLDivElement | null) => {
					if (node) {
						withGeometry(node, geometry);
						box.current = node;
					}
					ref(node);
				},
				[ref]
			);
			return shown ? <div ref={attach} /> : null;
		}

		const view = render(<Harness shown itemCount={1} />);
		act(() => {
			box.current!.scrollTop = 100;
			box.current!.dispatchEvent(new Event('scroll'));
		});
		geometry.scrollHeight += 300;
		view.rerender(<Harness shown itemCount={2} />);
		expect(state.isAtBottom).toBe(false);
		expect(state.newItemCount).toBe(1);

		view.rerender(<Harness shown={false} itemCount={2} />);
		view.rerender(<Harness shown itemCount={2} />);
		expect(state.isAtBottom).toBe(true);
		expect(state.hasNewContent).toBe(false);
		expect(state.newItemCount).toBe(0);
		expect(box.current!.scrollTop).toBe(geometry.scrollHeight);
	});
});
