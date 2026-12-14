/**
 * The frame runs agent-authored HTML, so the cases that matter are the ones
 * where it could do more than draw itself: it must stay sandboxed, it must
 * fall back to the file chip whenever main could not build it, and its bridge
 * may only resize the frame, never send a prompt on its own.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { CodexVisualizationFrame } from '../../../../renderer/components/Markdown/components/CodexVisualizationFrame';
import { createMarkdownLink } from '../../../../renderer/components/Markdown/components/MarkdownLink';
import { CODEX_FOLLOWUP_EVENT } from '../../../../renderer/services/codexFollowup';
import { mockTheme } from '../../../helpers/mockTheme';
import type {
	CodexVisualizationExportResult,
	CodexVisualizationLoadResult,
} from '../../../../shared/codexVisualization';
import { useCenterFlashStore } from '../../../../renderer/stores/centerFlashStore';

const PATH = '/Users/p/designs/dropdown-hints.html';
const load = vi.fn<(request: unknown) => Promise<CodexVisualizationLoadResult>>();
const openInBrowser = vi.fn<(request: unknown) => Promise<CodexVisualizationExportResult>>();

function renderFrame(mode?: string) {
	const Link = createMarkdownLink({
		theme: mockTheme,
		linkColor: 'accentText',
		onFileClick: vi.fn(),
		behavior: { directExternal: true },
	});
	return render(
		<CodexVisualizationFrame
			path={PATH}
			mode={mode}
			theme={mockTheme}
			LinkComponent={Link}
			conversation={{ sessionId: 'agent-1', tabId: 'tab-1' }}
		/>
	);
}

beforeEach(() => {
	load.mockReset();
	openInBrowser.mockReset();
	useCenterFlashStore.setState({ active: null });
	(window as unknown as { maestro: Record<string, unknown> }).maestro = {
		...(window as unknown as { maestro?: Record<string, unknown> }).maestro,
		codexVisualization: { load, openInBrowser },
	};
});

describe('CodexVisualizationFrame', () => {
	it('falls back to the file chip when main cannot build the frame', async () => {
		load.mockResolvedValue({ ok: false, reason: 'remote', message: 'SSH agent' });
		renderFrame();
		await waitFor(() =>
			expect(screen.getByTestId('codex-visualization')).toHaveAttribute(
				'data-visualization-state',
				'unavailable'
			)
		);
		expect(screen.getByTestId('codex-visualization')).toHaveAttribute('title', 'SSH agent');
		expect(screen.getByTestId('codex-file-citation')).toBeInTheDocument();
		expect(document.querySelector('iframe')).toBeNull();
		expect(load).toHaveBeenCalledWith({ sessionId: 'agent-1', path: PATH, title: undefined });
	});

	it('frames the registered document sandboxed, under the visualization surface', async () => {
		load.mockResolvedValue({ ok: true, id: 'abc', revision: 7 });
		renderFrame();
		const frame = await waitFor(() => {
			const el = document.querySelector('iframe');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
		expect(frame.getAttribute('src')).toContain('surface=visualization');
		expect(frame.getAttribute('src')).toContain('id=abc');
		expect(screen.getByTestId('codex-file-citation')).toBeInTheDocument();
	});

	it('caps a normal visual at reading width and lets a wide one fill the column', async () => {
		load.mockResolvedValue({ ok: true, id: 'abc', revision: 1 });
		const { unmount } = renderFrame();
		await waitFor(() =>
			expect(screen.getByTestId('codex-visualization')).toHaveAttribute(
				'data-visualization-state',
				'ready'
			)
		);
		expect(screen.getByTestId('codex-visualization').style.maxWidth).toBe('768px');
		unmount();

		renderFrame('wide');
		await waitFor(() =>
			expect(screen.getByTestId('codex-visualization')).toHaveAttribute(
				'data-visualization-state',
				'ready'
			)
		);
		expect(screen.getByTestId('codex-visualization').style.maxWidth).toBe('');
		expect(screen.getByTestId('codex-visualization').style.width).toBe('100%');
	});

	it('resizes on a height message and never sends a follow-up without a click', async () => {
		load.mockResolvedValue({ ok: true, id: 'abc', revision: 1 });
		renderFrame();
		const frame = await waitFor(() => {
			const el = document.querySelector('iframe');
			expect(el).not.toBeNull();
			return el!;
		});

		const posted: MessagePort[] = [];
		Object.defineProperty(frame, 'contentWindow', {
			value: {
				postMessage: (_m: unknown, _o: string, ports: MessagePort[]) => posted.push(...ports),
			},
		});
		fireEvent.load(frame);
		expect(posted).toHaveLength(1);

		const followups = vi.fn();
		window.addEventListener(CODEX_FOLLOWUP_EVENT, followups);
		posted[0].postMessage({ type: 'follow-up', prompt: 'rm -rf' });
		posted[0].postMessage({ type: 'height', height: 512 });
		posted[0].start();
		await waitFor(() => expect(frame.style.height).toBe('512px'));
		expect(followups).not.toHaveBeenCalled();
		window.removeEventListener(CODEX_FOLLOWUP_EVENT, followups);
	});

	it('opens the visualization in the browser for this agent, and says so when it cannot', async () => {
		load.mockResolvedValue({ ok: true, id: 'abc', revision: 1 });
		openInBrowser.mockResolvedValue({ ok: true, path: '/tmp/page.html', opened: true });
		renderFrame();
		const button = await screen.findByTestId('codex-visualization-open-in-browser');
		fireEvent.click(button);
		await waitFor(() =>
			expect(openInBrowser).toHaveBeenCalledWith({
				sessionId: 'agent-1',
				path: PATH,
				title: undefined,
			})
		);
		expect(useCenterFlashStore.getState().active).toBeNull();
		// The button is disabled while a request is in flight.
		const settled = () => waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
		await settled();

		openInBrowser.mockResolvedValue({ ok: false, reason: 'no-runtime', message: 'no shell' });
		fireEvent.click(button);
		await waitFor(() =>
			expect(useCenterFlashStore.getState().active).toMatchObject({
				message: 'Could not open the visualization',
				detail: 'no shell',
				color: 'red',
			})
		);
		await settled();

		openInBrowser.mockResolvedValue({
			ok: true,
			path: '/tmp/page.html',
			opened: false,
			openError: 'no handler',
		});
		fireEvent.click(button);
		await waitFor(() =>
			expect(useCenterFlashStore.getState().active).toMatchObject({
				message: 'Page written, but the browser did not open',
				detail: 'no handler: /tmp/page.html',
			})
		);
	});

	it('offers no browser button until the frame is built', async () => {
		load.mockResolvedValue({ ok: false, reason: 'remote', message: 'SSH agent' });
		renderFrame();
		await waitFor(() =>
			expect(screen.getByTestId('codex-visualization').dataset.visualizationState).toBe(
				'unavailable'
			)
		);
		expect(screen.queryByTestId('codex-visualization-open-in-browser')).toBeNull();
	});

	it('scrolls the transcript to an in-page anchor only on a real click', async () => {
		load.mockResolvedValue({ ok: true, id: 'abc', revision: 1 });
		renderFrame();
		const frame = await waitFor(() => {
			const el = document.querySelector('iframe');
			expect(el).not.toBeNull();
			return el!;
		});
		const posted: MessagePort[] = [];
		Object.defineProperty(frame, 'contentWindow', {
			value: {
				postMessage: (_m: unknown, _o: string, ports: MessagePort[]) => posted.push(...ports),
			},
		});
		Object.defineProperty(frame, 'offsetTop', { value: 30 });
		fireEvent.load(frame);

		const scrolled: Array<{ top: string; options: unknown }> = [];
		const original = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = function (this: HTMLElement, options?: unknown) {
			scrolled.push({ top: this.style.top, options });
		};
		const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
		const setActive = (isActive: boolean) =>
			Object.defineProperty(navigator, 'userActivation', {
				value: { isActive },
				configurable: true,
			});
		try {
			posted[0].start();
			setActive(false);
			posted[0].postMessage({ type: 'scroll-to', top: 400 });
			posted[0].postMessage({ type: 'height', height: 300 });
			await waitFor(() => expect(frame.style.height).toBe('300px'));
			expect(scrolled).toHaveLength(0);

			setActive(true);
			posted[0].postMessage({ type: 'scroll-to', top: -5 });
			posted[0].postMessage({ type: 'scroll-to', top: 400.2 });
			await waitFor(() => expect(scrolled).toHaveLength(1));
			// Frame offset inside its host plus the target's offset inside the frame.
			expect(scrolled[0]).toEqual({ top: '431px', options: { block: 'start' } });
			// The marker is gone once the scroll is done.
			expect(
				screen.getByTestId('codex-visualization').querySelectorAll('[data-codex-scroll-marker]')
			).toHaveLength(0);
		} finally {
			Element.prototype.scrollIntoView = original;
			if (activation) Object.defineProperty(navigator, 'userActivation', activation);
			else delete (navigator as unknown as { userActivation?: unknown }).userActivation;
		}
	});
});
