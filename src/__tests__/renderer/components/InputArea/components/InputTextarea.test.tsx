import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps, RefObject } from 'react';
import { InputTextarea } from '../../../../../renderer/components/InputArea/components/InputTextarea';
import { KEYSTROKE_TEXTAREA_MAX_HEIGHT } from '../../../../../renderer/utils/textareaSizing';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { createInputAreaSession, inputAreaTheme } from '../_fixtures';

/**
 * jsdom performs no layout, so the browser's scroll clamping (scrollTop can
 * never exceed scrollHeight - clientHeight) does not exist here. Install it by
 * hand: that clamp IS the bug being reproduced. While the overlay is still one
 * row short, a copied scrollTop gets clamped and the glyphs sit above the caret.
 */
function makeScrollable(el: HTMLElement, scrollHeight: number, clientHeight: number) {
	let scrollTop = 0;
	let currentScrollHeight = scrollHeight;
	Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
	Object.defineProperty(el, 'scrollHeight', {
		get: () => currentScrollHeight,
		configurable: true,
	});
	Object.defineProperty(el, 'scrollTop', {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = Math.max(0, Math.min(v, currentScrollHeight - clientHeight));
		},
		configurable: true,
	});
	return {
		grow: (nextScrollHeight: number) => {
			currentScrollHeight = nextScrollHeight;
		},
	};
}

type TextareaProps = ComponentProps<typeof InputTextarea>;

function renderTextarea(overrides: Partial<TextareaProps> = {}) {
	const inputRef: RefObject<HTMLTextAreaElement> = { current: null };
	const props: TextareaProps = {
		agentId: 'session-1',
		agentName: 'MySession',
		toolType: 'claude-code',
		theme: inputAreaTheme,
		isTerminalMode: false,
		inputValue: 'first line',
		spellCheckEnabled: false,
		inputRef,
		onInputFocus: vi.fn(),
		onChange: vi.fn(),
		handleInputKeyDown: vi.fn(),
		handlePaste: vi.fn(),
		handleDrop: vi.fn(),
		...overrides,
	};
	const view = render(<InputTextarea {...props} />);
	const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
	const overlay = view.container.querySelector('.maestro-input-text-overlay') as HTMLDivElement;
	return {
		...view,
		textarea,
		overlay,
		// Re-query after a rerender that unmounts/remounts the overlay (mode flip,
		// last mention deleted) - the captured `overlay` node is stale by then.
		getOverlay: () =>
			view.container.querySelector('.maestro-input-text-overlay') as HTMLDivElement | null,
		rerenderWith: (value: string) => view.rerender(<InputTextarea {...props} inputValue={value} />),
		rerenderProps: (next: Partial<TextareaProps>) =>
			view.rerender(<InputTextarea {...props} {...next} />),
	};
}

describe('InputTextarea', () => {
	it('caps the textarea with the shared KEYSTROKE_TEXTAREA_MAX_HEIGHT constant', () => {
		const { textarea } = renderTextarea();

		// Locks the dedupe in: the CSS cap must stay the same value the resize
		// logic clamps to, never a re-hard-coded `11rem`.
		expect(textarea.style.maxHeight).toBe(`${KEYSTROKE_TEXTAREA_MAX_HEIGHT}px`);
		expect(textarea.style.maxHeight).toBe('176px');
	});

	it('keeps native text visible and skips decoration without a recognized mention', () => {
		const { textarea, overlay } = renderTextarea({ inputValue: 'plain text, no mention' });

		expect(overlay).toBeNull();
		expect(textarea).toHaveStyle({ color: inputAreaTheme.colors.textMain });
	});

	it('does not render the overlay in terminal mode', () => {
		const { container, textarea } = renderTextarea({ isTerminalMode: true });

		expect(container.querySelector('.maestro-input-text-overlay')).toBeNull();
		expect(textarea.style.color).not.toBe('transparent');
	});

	it('restores mention decoration when the selected textarea loses focus', () => {
		const { textarea, overlay } = renderTextarea({ inputValue: 'check @src/index.ts now' });

		textarea.focus();
		textarea.setSelectionRange(0, 5);
		fireEvent(document, new Event('selectionchange'));

		expect(overlay).toHaveStyle({ visibility: 'hidden' });

		// Chromium stops painting the selection on blur, so the chip has to come
		// back with it - nothing else fires until the user clicks back in.
		fireEvent.blur(textarea);

		expect(overlay).toHaveStyle({ visibility: 'visible' });
	});

	it('clears stale selection state while the decoration is unmounted', () => {
		const { textarea, getOverlay, rerenderProps } = renderTextarea({
			inputValue: 'check @src/index.ts now',
		});

		textarea.focus();
		textarea.setSelectionRange(0, 5);
		fireEvent(document, new Event('selectionchange'));

		expect(getOverlay()).toHaveStyle({ visibility: 'hidden' });

		// Terminal mode unmounts the overlay AND detaches the selectionchange
		// listener, so nothing can clear `hasSelection` while it is gone. Coming
		// back must not restore a permanently hidden decoration layer.
		rerenderProps({ isTerminalMode: true });
		expect(getOverlay()).toBeNull();

		rerenderProps({ isTerminalMode: false });
		expect(getOverlay()).toHaveStyle({ visibility: 'visible' });
	});

	it('re-syncs the overlay after the grown content commits, repairing the stale clamp', () => {
		const { textarea, overlay, rerenderWith } = renderTextarea({
			inputValue: 'line one @src/index.ts',
		});

		// Text region is 8 rows of 20px. The textarea has already outgrown it; the
		// overlay is still rendering the shorter, pre-keystroke content.
		makeScrollable(textarea, 220, 160);
		const overlayScroll = makeScrollable(overlay, 160, 160);

		// Native caret auto-scroll happens BEFORE React commits the taller overlay.
		textarea.scrollTop = 60;
		fireEvent.scroll(textarea);

		// The stale overlay cannot reach 60, so the browser clamps it: this is the
		// desync the user sees as a clipped final row.
		expect(overlay.scrollTop).toBe(0);
		expect(overlay.scrollTop).not.toBe(textarea.scrollTop);

		// Commit the taller overlay content. The layout effect keyed on the rendered
		// segments re-copies the scroll position once the overlay can actually reach it.
		overlayScroll.grow(220);
		rerenderWith('line one @src/index.ts\nline two');

		expect(overlay.scrollTop).toBe(60);
		expect(overlay.scrollTop).toBe(textarea.scrollTop);
	});

	it('keeps syncing the overlay on user-driven scrolling', () => {
		const { textarea, overlay } = renderTextarea({ inputValue: 'line one @src/index.ts' });

		makeScrollable(textarea, 400, 160);
		makeScrollable(overlay, 400, 160);

		textarea.scrollTop = 90;
		textarea.scrollLeft = 7;
		fireEvent.scroll(textarea);

		expect(overlay.scrollTop).toBe(90);
		expect(overlay.scrollLeft).toBe(7);
	});
});

/**
 * The composer's font is what tells you at a glance whether what you are typing
 * is a shell line or a sentence.
 *
 * Command mode and the terminal composer take a fixed-pitch face - a command
 * line is shell text, and the card it ends up in renders it the same way. AI
 * command mode does not: that draft is prose, and the command the model
 * proposes gets monospace when it appears in the proposal card.
 *
 * "No override" reads as the empty string. The composer does set
 * `fontFamily: 'inherit'` in SHARED_TYPOGRAPHY (so the decorative overlay is
 * measured on the same face as the textarea), but jsdom's cssstyle drops the
 * `inherit` keyword, so both "unset" and "inherit" surface as `''` here. Either
 * way the assertion says what matters: no fixed-pitch stack was substituted.
 */
describe('InputTextarea font', () => {
	beforeEach(() => {
		// A real proportional face, and the one this was found with: it resolves
		// perfectly well, so no amount of fallback appending fixes it on its own.
		useSettingsStore.setState({ fontFamily: 'Avenir Next' });
	});

	it('types a command-mode draft in a fixed-pitch stack', () => {
		const { textarea } = renderTextarea({ isCommandModeDraft: true });

		expect(textarea.style.fontFamily).toMatch(/monospace/);
	});

	it('types a terminal-mode command in a fixed-pitch stack', () => {
		const { textarea } = renderTextarea({ isTerminalMode: true });

		expect(textarea.style.fontFamily).toMatch(/monospace/);
	});

	it('leaves an AI command request in the app font', () => {
		const { textarea } = renderTextarea({ isAiCommandDraft: true });

		expect(textarea.style.fontFamily).toBe('');
	});

	it('leaves an ordinary agent message in the app font', () => {
		const { textarea } = renderTextarea();

		expect(textarea.style.fontFamily).toBe('');
	});

	// The overlay is enabled for everything but terminal mode, so a command-mode
	// draft carrying an `@mention` paints chips under monospace glyphs. Measured
	// on a different face, every chip lands off the word it belongs to.
	it('gives the mention overlay the same fixed-pitch font as the textarea', () => {
		const { textarea, overlay } = renderTextarea({
			isCommandModeDraft: true,
			inputValue: 'grep @src/app.ts',
		});

		expect(overlay).not.toBeNull();
		expect(overlay.style.fontFamily).toBe(textarea.style.fontFamily);
		expect(overlay.style.fontFamily).toMatch(/monospace/);
	});
});

/**
 * Enter queues a message while the active tab works, so in Studio the empty
 * composer says so instead of inviting a question it will not send yet.
 */
describe('InputTextarea placeholder', () => {
	function seedActiveTab(state: 'busy' | 'idle') {
		const session = createInputAreaSession({ name: 'Development' });
		session.aiTabs = session.aiTabs.map((tab) => ({ ...tab, state }));
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		return session;
	}

	function setStudio(studio: boolean) {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio } }));
	}

	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		setStudio(false);
	});

	it('tells the user a message will be queued while the active tab works', () => {
		setStudio(true);
		const session = seedActiveTab('busy');
		const { textarea } = renderTextarea({
			agentId: session.id,
			agentName: session.name,
			toolType: session.toolType,
			inputValue: '',
		});

		expect(textarea.placeholder).toBe('Development is working. Your message will be queued');
	});

	it('keeps the usual Studio prompt while the active tab is idle', () => {
		setStudio(true);
		const session = seedActiveTab('idle');
		const { textarea } = renderTextarea({
			agentId: session.id,
			agentName: session.name,
			toolType: session.toolType,
			inputValue: '',
		});

		expect(textarea.placeholder).toBe('Ask Development anything, or type / for commands');
	});

	it('switches back to the usual prompt when the turn ends', () => {
		setStudio(true);
		const session = seedActiveTab('busy');
		const { textarea } = renderTextarea({
			agentId: session.id,
			agentName: session.name,
			toolType: session.toolType,
			inputValue: '',
		});

		act(() => {
			seedActiveTab('idle');
		});

		expect(textarea.placeholder).toBe('Ask Development anything, or type / for commands');
	});

	it('keeps the Classic placeholder while busy with Studio off', () => {
		const session = seedActiveTab('busy');
		const { textarea } = renderTextarea({
			agentId: session.id,
			agentName: session.name,
			toolType: session.toolType,
			inputValue: '',
		});

		expect(textarea.placeholder).toMatch(/^Talking to Development powered by /);
	});

	it('keeps the shell placeholder in terminal mode while busy', () => {
		setStudio(true);
		const session = seedActiveTab('busy');
		const { textarea } = renderTextarea({
			agentId: session.id,
			agentName: session.name,
			toolType: session.toolType,
			inputValue: '',
			isTerminalMode: true,
		});

		expect(textarea.placeholder).toBe('Run shell command...');
	});
});
