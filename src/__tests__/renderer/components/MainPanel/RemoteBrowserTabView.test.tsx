import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RemoteBrowserTabView } from '../../../../renderer/components/MainPanel/RemoteBrowserTabView';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { BrowserTab } from '../../../../shared/browserPage';
import type { BrowserRelayInput } from '../../../../shared/browserRelay';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const tab: BrowserTab = {
	id: 'browser-1',
	url: 'https://example.test',
	title: 'Example',
	createdAt: 0,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};

describe('remote browser text input', () => {
	let originalApi: typeof window.maestro.browserSession;
	const relayInput = vi.fn<(id: string, input: BrowserRelayInput) => Promise<void>>();

	beforeEach(() => {
		vi.useFakeTimers();
		relayInput.mockReset().mockResolvedValue(undefined);
		vi.stubGlobal(
			'Image',
			class {
				src = '';
				decode = () => Promise.resolve();
			}
		);
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				disconnect() {}
			}
		);
		originalApi = window.maestro.browserSession;
		window.maestro.browserSession = {
			...originalApi,
			relayOpen: vi.fn().mockResolvedValue('lease-1'),
			relayClose: vi.fn().mockResolvedValue(undefined),
			relayInput,
			relayFrame: vi.fn().mockResolvedValue({
				...tab,
				dataUrl: 'data:image/png;base64,dGVzdA==',
				width: 1024,
				height: 768,
			}),
		};
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'session-1', browserTabs: [tab] })],
		});
	});

	afterEach(() => {
		cleanup();
		window.maestro.browserSession = originalApi;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('waits for the host connection before consuming a docs navigation request', async () => {
		const relayAction = vi.fn().mockResolvedValue(undefined);
		window.maestro.browserSession.relayAction = relayAction;
		const onUpdateTab = vi.fn();
		const url = 'https://docs.runmaestro.ai/cue';
		const { rerender } = render(
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: url }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		expect(relayAction).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(relayAction).toHaveBeenCalledWith('lease-1', { kind: 'navigate', url });
		expect(onUpdateTab).toHaveBeenCalledWith(tab.id, { requestedUrl: undefined });
		rerender(
			<RemoteBrowserTabView
				tab={{ ...tab, url: 'https://docs.runmaestro.ai/redirected' }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		await act(() => vi.advanceTimersByTimeAsync(250));
		expect(relayAction).toHaveBeenCalledTimes(1);
	});

	it('retains a pending request and reports rejection across subsequent frames', async () => {
		let reject!: (error: Error) => void;
		const relayAction = vi.fn().mockImplementation(
			() =>
				new Promise((_resolve, fail) => {
					reject = fail;
				})
		);
		window.maestro.browserSession.relayAction = relayAction;
		const onUpdateTab = vi.fn();
		render(
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: 'https://docs.runmaestro.ai/cue' }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(relayAction).toHaveBeenCalledTimes(1);
		expect(onUpdateTab).not.toHaveBeenCalled();
		await act(async () => reject(new Error('Navigation refused')));
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(screen.getByRole('alert')).toHaveTextContent('Navigation refused');
		expect(onUpdateTab).toHaveBeenCalledExactlyOnceWith(tab.id, { requestedUrl: undefined });
		expect(relayAction).toHaveBeenCalledTimes(1);
	});

	it('does not clear a newer request when the previous navigation settles', async () => {
		let finish!: () => void;
		let finishNext!: () => void;
		window.maestro.browserSession.relayAction = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						finish = resolve;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						finishNext = resolve;
					})
			);
		const onUpdateTab = vi.fn();
		const { rerender } = render(
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: 'https://docs.runmaestro.ai/cue' }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		await act(() => vi.advanceTimersByTimeAsync(0));
		rerender(
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: 'https://docs.runmaestro.ai/playbooks' }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		await act(async () => finish());
		expect(onUpdateTab).not.toHaveBeenCalled();
		await act(async () => finishNext());
		expect(onUpdateTab).toHaveBeenCalledExactlyOnceWith(tab.id, { requestedUrl: undefined });
	});

	it('keeps the latest A pending through an A to B to A navigation sequence', async () => {
		const complete: Array<() => void> = [];
		window.maestro.browserSession.relayAction = vi.fn(
			() => new Promise<void>((resolve) => complete.push(resolve))
		);
		const onUpdateTab = vi.fn();
		const renderView = (url: string) => (
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: url }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		const a = 'https://docs.runmaestro.ai/cue';
		const { rerender } = render(renderView(a));
		await act(() => vi.advanceTimersByTimeAsync(0));
		rerender(renderView('https://docs.runmaestro.ai/playbooks'));
		rerender(renderView(a));
		await act(async () => complete[0]());
		expect(onUpdateTab).not.toHaveBeenCalled();
		await act(async () => complete[1]());
		expect(onUpdateTab).not.toHaveBeenCalled();
		await act(async () => complete[2]());
		expect(onUpdateTab).toHaveBeenCalledExactlyOnceWith(tab.id, { requestedUrl: undefined });
	});

	it('reports a full queue without silently dropping the request', async () => {
		relayInput.mockImplementation(() => new Promise(() => {}));
		const onUpdateTab = vi.fn();
		const { rerender } = render(
			<RemoteBrowserTabView tab={tab} theme={mockTheme} onUpdateTab={onUpdateTab} />
		);
		await act(() => vi.advanceTimersByTimeAsync(0));
		const keyboard = screen.getByLabelText('Host browser keyboard input');
		for (let i = 0; i < 128; i++)
			fireEvent.paste(keyboard, { clipboardData: { getData: () => 'x' } });
		rerender(
			<RemoteBrowserTabView
				tab={{ ...tab, requestedUrl: 'https://docs.runmaestro.ai/cue' }}
				theme={mockTheme}
				onUpdateTab={onUpdateTab}
			/>
		);
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(screen.getByRole('alert')).toHaveTextContent(
			'Remote browser input is waiting for the host'
		);
		expect(onUpdateTab).toHaveBeenCalledWith(tab.id, { requestedUrl: undefined });
	});

	it('sends complete Unicode pastes in ordered bounded chunks before subsequent typing', async () => {
		let finishFirst!: () => void;
		relayInput.mockReturnValueOnce(
			new Promise((resolve) => {
				finishFirst = resolve;
			})
		);
		render(<RemoteBrowserTabView tab={tab} theme={mockTheme} onUpdateTab={vi.fn()} />);
		await act(() => vi.advanceTimersByTimeAsync(0));
		const keyboard = screen.getByLabelText('Host browser keyboard input');
		const text = 'a'.repeat(16_383) + '\u{1f600}' + 'b'.repeat(16_384);
		fireEvent.paste(keyboard, { clipboardData: { getData: () => text } });
		fireEvent.change(keyboard, { target: { value: 'next' } });
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(relayInput).toHaveBeenCalledTimes(1);
		const first = relayInput.mock.calls[0][1];
		expect(first.type === 'text' && first.text.length).toBe(16_383);
		finishFirst();
		await act(() => vi.advanceTimersByTimeAsync(0));
		const texts = relayInput.mock.calls.map(([, input]) =>
			input.type === 'text' ? input.text : ''
		);
		expect(texts.map((value) => value.length)).toEqual([16_383, 16_384, 2, 4]);
		expect(texts.slice(0, -1).join('') === text).toBe(true);
		expect(texts[1].startsWith('\u{1f600}')).toBe(true);
		expect(texts[texts.length - 1]).toBe('next');
	});

	it('stops an in-flight paste when its presentation is unmounted', async () => {
		let finishFirst!: () => void;
		relayInput.mockReturnValueOnce(
			new Promise((resolve) => {
				finishFirst = resolve;
			})
		);
		const { unmount } = render(
			<RemoteBrowserTabView tab={tab} theme={mockTheme} onUpdateTab={vi.fn()} />
		);
		await act(() => vi.advanceTimersByTimeAsync(0));
		fireEvent.paste(screen.getByLabelText('Host browser keyboard input'), {
			clipboardData: { getData: () => 'a'.repeat(32_768) },
		});
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(relayInput).toHaveBeenCalledTimes(1);
		unmount();
		finishFirst();
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(relayInput).toHaveBeenCalledTimes(1);
	});
});
