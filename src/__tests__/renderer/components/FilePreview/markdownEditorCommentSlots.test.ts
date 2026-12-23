/**
 * Tests for the editor half of File Preview review comments:
 *
 *  - `commentSlotsExtension` tints the commented lines and reserves one block
 *    element under each slot's last line, handed to the host (which renders
 *    the shared comment card / box into it with a portal).
 *  - the visible text area (scroller minus gutters) is published for the slots,
 *    and follows the gutters.
 *  - `onLineContextMenu` turns a right-click on a line's text into its line
 *    number, without taking over a right-click on the selection or the native
 *    spellcheck menu.
 *
 * jsdom has no layout, so the click's document position is stood in with a
 * `posAtCoords` stub; everything else runs through a real EditorView.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
	COMMENT_SLOT_CLASS,
	SLOT_LEFT_VAR,
	SLOT_WIDTH_VAR,
	commentSlotsExtension,
	setCommentSlots,
} from '../../../../renderer/components/FilePreview/markdownEditor/commentSlots';
import { buildEditorExtensions } from '../../../../renderer/components/FilePreview/markdownEditor/extensions';

const DOC = 'one\ntwo\nthree\nfour';

function mount(extensions: Extension): EditorView {
	const parent = document.createElement('div');
	document.body.appendChild(parent);
	return new EditorView({ state: EditorState.create({ doc: DOC, extensions }), parent });
}

afterEach(() => {
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

describe('commentSlotsExtension', () => {
	it('hands the host one slot element per comment and tints its lines', () => {
		const onSlot = vi.fn();
		const view = mount(commentSlotsExtension(onSlot));
		view.dispatch({
			effects: setCommentSlots.of({
				slots: [{ id: 'c1', startLine: 2, endLine: 3 }],
				lineColor: 'rgba(1, 2, 3, 0.5)',
			}),
		});

		const slot = view.dom.querySelector<HTMLElement>(`.${COMMENT_SLOT_CLASS}`);
		expect(slot?.dataset.commentSlot).toBe('c1');
		expect(slot?.contentEditable).toBe('false');
		expect(onSlot).toHaveBeenCalledWith('c1', slot);

		const tinted = Array.from(view.dom.querySelectorAll<HTMLElement>('.cm-line'))
			.filter((line) => line.style.backgroundColor)
			.map((line) => line.textContent);
		expect(tinted).toEqual(['two', 'three']);
		// The slot hangs under the LAST commented line.
		expect(slot?.previousElementSibling?.textContent).toBe('three');
		view.destroy();
	});

	it('tells the host when a slot goes away', () => {
		const onSlot = vi.fn();
		const view = mount(commentSlotsExtension(onSlot));
		const payload = { slots: [{ id: 'c1', startLine: 1, endLine: 1 }], lineColor: 'red' };
		view.dispatch({ effects: setCommentSlots.of(payload) });
		const el = onSlot.mock.calls[0][1];
		view.dispatch({ effects: setCommentSlots.of({ ...payload, slots: [] }) });
		expect(onSlot).toHaveBeenLastCalledWith('c1', null, el);
		expect(view.dom.querySelector(`.${COMMENT_SLOT_CLASS}`)).toBeNull();
		view.destroy();
	});

	it('takes the new height of a slot without rebuilding its element', () => {
		const resize = new Map<Element, () => void>();
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(private readonly callback: () => void) {}
				observe(target: Element) {
					resize.set(target, this.callback);
				}
				unobserve() {}
				disconnect() {}
			}
		);
		const onSlot = vi.fn();
		const view = mount(commentSlotsExtension(onSlot));
		const payload = { slots: [{ id: 'c1', startLine: 2, endLine: 2 }], lineColor: 'red' };
		view.dispatch({ effects: setCommentSlots.of(payload) });
		const slot = view.dom.querySelector<HTMLElement>(`.${COMMENT_SLOT_CLASS}`)!;
		const top = () => view.lineBlockAt(view.state.doc.line(3).from).top;
		const before = top();

		const resizeTo = (height: number) => {
			Object.defineProperty(slot, 'offsetHeight', { configurable: true, value: height });
			resize.get(slot)!();
		};
		resizeTo(100);
		const at100 = top();
		expect(at100).not.toBe(before);
		resizeTo(180);
		expect(top() - at100).toBe(80);

		// The same element, so the comment box in it keeps its focus and draft,
		// and the height outlives a new list of slots.
		view.dispatch({ effects: setCommentSlots.of({ ...payload, lineColor: 'blue' }) });
		expect(top() - at100).toBe(80);
		expect(view.dom.querySelector(`.${COMMENT_SLOT_CLASS}`)).toBe(slot);
		expect(onSlot).toHaveBeenCalledTimes(1);
		view.destroy();
	});

	it('clamps a slot past the end of the document onto the last line', () => {
		const view = mount(commentSlotsExtension(vi.fn()));
		view.dispatch({
			effects: setCommentSlots.of({
				slots: [{ id: 'x', startLine: 9, endLine: 12 }],
				lineColor: 'red',
			}),
		});
		const slot = view.dom.querySelector(`.${COMMENT_SLOT_CLASS}`);
		expect(slot?.previousElementSibling?.textContent).toBe('four');
		view.destroy();
	});
});

describe('comment slot extent', () => {
	/** Stand in for layout: a scroller of `width` with `gutter` px of gutters. */
	function layout(view: EditorView, size: { width: number; gutter: number }) {
		Object.defineProperty(view.scrollDOM, 'clientWidth', { configurable: true, value: size.width });
		Object.defineProperty(view.contentDOM, 'offsetLeft', {
			configurable: true,
			value: size.gutter,
		});
	}

	const extent = (view: EditorView) => [
		view.scrollDOM.style.getPropertyValue(SLOT_LEFT_VAR),
		view.scrollDOM.style.getPropertyValue(SLOT_WIDTH_VAR),
	];

	it('is the scroller width minus the gutters, less a spare pixel', async () => {
		const view = mount(commentSlotsExtension(vi.fn()));
		layout(view, { width: 800, gutter: 30 });
		await vi.waitFor(() => expect(extent(view)).toEqual(['30px', '769px']));
		view.destroy();
	});

	it('follows the gutters when the document or the configuration changes', async () => {
		const compartment = new Compartment();
		const view = mount([commentSlotsExtension(vi.fn()), compartment.of([])]);
		layout(view, { width: 800, gutter: 30 });
		await vi.waitFor(() => expect(extent(view)).toEqual(['30px', '769px']));

		layout(view, { width: 800, gutter: 40 });
		view.dispatch({ changes: { from: 0, insert: 'zero\n' } });
		await vi.waitFor(() => expect(extent(view)).toEqual(['40px', '759px']));

		layout(view, { width: 800, gutter: 0 });
		view.dispatch({ effects: compartment.reconfigure(EditorView.editable.of(false)) });
		await vi.waitFor(() => expect(extent(view)).toEqual(['0px', '799px']));
		view.destroy();
	});
});

describe('onLineContextMenu', () => {
	function mountMenus(opts: { spellCheck?: boolean } = {}) {
		const onLine = vi.fn();
		const onSelection = vi.fn();
		const view = mount(
			buildEditorExtensions({
				wrap: true,
				showLineNumbers: true,
				spellCheck: opts.spellCheck ?? false,
				onLineContextMenu: onLine,
				onSelectionContextMenu: onSelection,
			})
		);
		return { view, onLine, onSelection };
	}

	function rightClickAt(view: EditorView, pos: number): MouseEvent {
		vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
		const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
		view.contentDOM.dispatchEvent(event);
		return event;
	}

	it('reports the line under the pointer and claims the event', () => {
		const { view, onLine, onSelection } = mountMenus();
		// Offset 9 is inside "three", line 3.
		const event = rightClickAt(view, 9);
		expect(onLine).toHaveBeenCalledWith(3, event);
		expect(onSelection).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(true);
		view.destroy();
	});

	it('leaves a right-click on the selection to the selection menu', () => {
		const { view, onLine, onSelection } = mountMenus();
		view.dispatch({ selection: { anchor: 4, head: 13 } });
		rightClickAt(view, 6);
		expect(onSelection).toHaveBeenCalledWith(
			expect.objectContaining({ startLine: 2, endLine: 3 }),
			expect.any(MouseEvent)
		);
		expect(onLine).not.toHaveBeenCalled();
		view.destroy();
	});

	it('keeps the native menu while spellcheck is on (its "Did you mean" lives there)', () => {
		const { view, onLine } = mountMenus({ spellCheck: true });
		const event = rightClickAt(view, 9);
		expect(onLine).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(false);
		view.destroy();
	});
});
