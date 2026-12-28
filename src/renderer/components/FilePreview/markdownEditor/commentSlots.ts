/**
 * Review comment slots for the CodeMirror editor: the GitHub-style "comment
 * under the line" layout of the Git Diff viewer, inside a text editor.
 *
 * The host says which lines carry a comment (`setCommentSlots`). For each slot
 * the editor tints the commented lines and reserves an empty block element
 * under the last one. The host renders the shared review components
 * (`ReviewCommentCard`, `ReviewCommentEditor`) into those elements with React
 * portals, so the editor never knows what a comment looks like and the comment
 * box never knows it lives inside CodeMirror.
 *
 * A slot element is handed to the host through `onSlotElement(id, el)` when
 * CodeMirror creates it, and `onSlotElement(id, null, el)` when it goes away.
 * Events inside a slot belong to the slot (`ignoreEvent`), so typing in a
 * comment box never edits the document.
 *
 * With word wrap off the content is as wide as the longest line, so a slot is
 * pinned to the visible text area instead (`slotExtent`): it stays in view when
 * the text scrolls sideways, and a long comment wraps inside it.
 */
import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import {
	Decoration,
	EditorView,
	ViewPlugin,
	WidgetType,
	type DecorationSet,
} from '@codemirror/view';

/** One comment (or the open comment box) and the lines it covers. */
export interface CommentSlot {
	/** Stable id: the comment id, or a fixed id for the open box. */
	id: string;
	/** 1-based, inclusive. The slot hangs under `endLine`. */
	startLine: number;
	endLine: number;
}

export interface CommentSlotsPayload {
	slots: readonly CommentSlot[];
	/** Background of a commented line (any CSS color). */
	lineColor: string;
}

/** Replace every slot. Dispatch with an empty list to clear them. */
export const setCommentSlots = StateEffect.define<CommentSlotsPayload>();

/** A slot changed height: the portal filled it, or its text re-wrapped. */
const slotResized = StateEffect.define<string>();

/** Hands a slot's element to the host; `el` is null when the slot goes away. */
export type CommentSlotElementCallback = (
	id: string,
	el: HTMLElement | null,
	previous?: HTMLElement
) => void;

/** CSS class of a slot element (tests and styling find it by this). */
export const COMMENT_SLOT_CLASS = 'cm-review-comment-slot';

class CommentSlotWidget extends WidgetType {
	/** Last measured height; undefined until the slot has been laid out. */
	private readonly height: number | undefined;

	constructor(
		readonly id: string,
		/** Measured heights by slot id, shared by every widget of one editor. */
		private readonly heights: Map<string, number>,
		private readonly onSlotElement: CommentSlotElementCallback
	) {
		super();
		this.height = heights.get(id);
	}

	eq(other: CommentSlotWidget): boolean {
		return other.id === this.id && other.height === this.height;
	}

	/** Only the height differs: keep the element, and the portal inside it. */
	updateDOM(_dom: HTMLElement, _view: EditorView, from: CommentSlotWidget): boolean {
		return from.id === this.id;
	}

	/** The same slot, with the height it has now. */
	remeasured(): CommentSlotWidget {
		return new CommentSlotWidget(this.id, this.heights, this.onSlotElement);
	}

	toDOM(view: EditorView): HTMLElement {
		const el = document.createElement('div');
		el.className = COMMENT_SLOT_CLASS;
		el.dataset.commentSlot = this.id;
		el.contentEditable = 'false';
		// The portal fills the slot after CodeMirror measured it empty, and its
		// text re-wraps when the slot's width changes. `requestMeasure` alone
		// misses both in a document shorter than the editor: CodeMirror only
		// re-reads line heights when the content box grows, and its minimum
		// height hides that. Replacing the widget makes it read them again, so
		// the gutter stays level with the lines below.
		if (typeof ResizeObserver !== 'undefined') {
			const observer = new ResizeObserver(() => {
				if (el.offsetHeight === this.heights.get(this.id)) return;
				this.heights.set(this.id, el.offsetHeight);
				view.dispatch({ effects: slotResized.of(this.id) });
			});
			observer.observe(el);
			slotObservers.set(el, observer);
		}
		this.onSlotElement(this.id, el);
		return el;
	}

	destroy(dom: HTMLElement): void {
		slotObservers.get(dom)?.disconnect();
		slotObservers.delete(dom);
		this.onSlotElement(this.id, null, dom);
	}

	get estimatedHeight(): number {
		return this.height ?? 64;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

const slotObservers = new WeakMap<HTMLElement, ResizeObserver>();

const slotDecoration = (widget: CommentSlotWidget) =>
	Decoration.widget({ widget, block: true, side: 1 });

function buildDecorations(
	doc: EditorView['state']['doc'],
	payload: CommentSlotsPayload,
	createWidget: (id: string) => CommentSlotWidget
): DecorationSet {
	const lineDecoration = Decoration.line({
		attributes: { style: `background-color: ${payload.lineColor}` },
	});
	const ranges: Range<Decoration>[] = [];
	const tinted = new Set<number>();
	for (const slot of payload.slots) {
		const last = Math.min(Math.max(1, slot.endLine), doc.lines);
		const first = Math.min(Math.max(1, slot.startLine), last);
		for (let n = first; n <= last; n++) {
			if (tinted.has(n)) continue;
			tinted.add(n);
			ranges.push(lineDecoration.range(doc.line(n).from));
		}
		ranges.push(slotDecoration(createWidget(slot.id)).range(doc.line(last).to));
	}
	// `true`: let CodeMirror sort them (line tints and slots interleave).
	return Decoration.set(ranges, true);
}

/** Swap one slot's widget for a remeasured one, which makes CodeMirror re-read heights. */
function remeasureSlot(decorations: DecorationSet, id: string): DecorationSet {
	for (const cursor = decorations.iter(); cursor.value; cursor.next()) {
		const { value, from } = cursor;
		const widget: unknown = value.spec.widget;
		if (!(widget instanceof CommentSlotWidget) || widget.id !== id) continue;
		return decorations.update({
			filter: (_from, _to, other) => other !== value,
			add: [slotDecoration(widget.remeasured()).range(from)],
		});
	}
	return decorations;
}

/** Where the visible text area starts (after the gutters), set on the scroller. */
export const SLOT_LEFT_VAR = '--cm-review-slot-left';
/** How wide the visible text area is, set on the scroller. */
export const SLOT_WIDTH_VAR = '--cm-review-slot-width';

/** With wrap on the content is already the visible width, so nothing applies. */
const slotTheme = EditorView.baseTheme({
	[`.cm-content:not(.cm-lineWrapping) > .${COMMENT_SLOT_CLASS}`]: {
		position: 'sticky',
		left: `var(${SLOT_LEFT_VAR}, 0px)`,
		width: `var(${SLOT_WIDTH_VAR}, auto)`,
	},
});

/**
 * Publishes the visible text area: the scroller's client width minus the
 * gutters. CodeMirror reports a resize as a geometry change; the gutters only
 * change width with the document (line count) or a reconfigure (font, line
 * numbers). A slot's own width changes none of these, so this cannot loop.
 */
const slotExtent = ViewPlugin.define((view) => {
	const measure = {
		key: SLOT_WIDTH_VAR,
		// `offsetLeft` ignores the scroll position but rounds; the spare pixel
		// keeps a fractional gutter from adding a sideways scroll.
		read: ({ scrollDOM, contentDOM: { offsetLeft } }: EditorView) => ({
			left: offsetLeft,
			width: scrollDOM.clientWidth - offsetLeft - 1,
		}),
		write: ({ left, width }: { left: number; width: number }, { scrollDOM }: EditorView) => {
			scrollDOM.style.setProperty(SLOT_LEFT_VAR, `${left}px`);
			scrollDOM.style.setProperty(SLOT_WIDTH_VAR, `${width}px`);
		},
	};
	view.requestMeasure(measure);
	return {
		update({ geometryChanged, docChanged, transactions }) {
			if (geometryChanged || docChanged || transactions.some((tr) => tr.reconfigured)) {
				view.requestMeasure(measure);
			}
		},
	};
});

/**
 * The slot field. Slots follow their text as the user types (the decorations
 * map through every change) until the host replaces them.
 */
export function commentSlotsExtension(onSlotElement: CommentSlotElementCallback): Extension {
	const heights = new Map<string, number>();
	const createWidget = (id: string) => new CommentSlotWidget(id, heights, onSlotElement);
	const field = StateField.define<DecorationSet>({
		create: () => Decoration.none,
		update(decorations, tr) {
			let next = decorations.map(tr.changes);
			for (const effect of tr.effects) {
				if (effect.is(setCommentSlots)) {
					next = buildDecorations(tr.state.doc, effect.value, createWidget);
				} else if (effect.is(slotResized)) {
					next = remeasureSlot(next, effect.value);
				}
			}
			return next;
		},
		provide: (f) => EditorView.decorations.from(f),
	});
	return [field, slotTheme, slotExtent];
}
