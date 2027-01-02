/** What the host is sent for a real mouse on a streamed browser tab. */
import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteBrowserTabView } from '../../../../renderer/components/MainPanel/RemoteBrowserTabView';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { BrowserTab } from '../../../../renderer/types';
import type { BrowserRelayFrame, BrowserRelayInput } from '../../../../shared/browserRelay';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const tab: BrowserTab = {
	id: 'browser-1',
	url: 'http://localhost:3000/',
	title: 'Dev',
	createdAt: 1,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};
const frame: BrowserRelayFrame = {
	dataUrl: 'data:image/png;base64,dGVzdA==',
	width: 800,
	height: 600,
	url: tab.url,
	title: tab.title,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};
const relayFrame = vi.fn<() => Promise<BrowserRelayFrame>>();
const relayInput = vi.fn<(id: string, input: BrowserRelayInput) => Promise<void>>();
const sent = () => relayInput.mock.calls.map(([, input]) => input);
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const surface = () => screen.getByRole('application', { name: 'Host browser page' });
const mouse = { pointerType: 'mouse', pointerId: 1 };

/** A press and release, at a time the test chooses. */
function click(timeStamp: number, clientX = 40, clientY = 50) {
	const at = { ...mouse, clientX, clientY, button: 0 };
	const down = createEvent.pointerDown(surface(), { ...at, buttons: 1 });
	Object.defineProperty(down, 'timeStamp', { value: timeStamp });
	fireEvent(surface(), down);
	fireEvent.pointerUp(surface(), { ...at, buttons: 0 });
}

beforeEach(() => {
	vi.useFakeTimers();
	relayFrame.mockReset().mockResolvedValue(frame);
	relayInput.mockReset().mockResolvedValue(undefined);
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			disconnect() {}
		}
	);
	vi.stubGlobal(
		'Image',
		class {
			src = '';
			naturalWidth = 800;
			decode = async () => {};
		}
	);
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
	Element.prototype.setPointerCapture = vi.fn();
	Object.assign(window.maestro.browserSession, {
		relayOpen: vi.fn(async () => crypto.randomUUID()),
		relayClose: vi.fn().mockResolvedValue(undefined),
		relayFrame,
		relayInput,
	});
	useSessionStore.setState({
		sessions: [createMockSession({ id: 'agent-1', browserTabs: [tab] })],
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function open() {
	const view = (isActive: boolean) => (
		<RemoteBrowserTabView tab={tab} theme={mockTheme} onUpdateTab={vi.fn()} isActive={isActive} />
	);
	const { rerender } = render(view(true));
	await settle();
	return { setActive: (isActive: boolean) => rerender(view(isActive)) };
}

describe('mouse input on a streamed browser tab', () => {
	it('names no button on a hover, and keeps the held ones on a drag', async () => {
		await open();
		fireEvent.pointerMove(surface(), { ...mouse, clientX: 5, clientY: 6, button: -1, buttons: 0 });
		await settle();
		fireEvent.pointerMove(surface(), { ...mouse, clientX: 7, clientY: 8, button: -1, buttons: 1 });
		await settle();
		expect(sent()).toMatchObject([
			{ type: 'mouseMove', x: 5, y: 6, buttons: 0 },
			{ type: 'mouseMove', x: 7, y: 8, buttons: 1 },
		]);
		for (const input of sent()) expect(input).not.toHaveProperty('button');
	});

	it('counts a double-click on its press and its release', async () => {
		await open();
		click(1000);
		click(1200);
		click(5000);
		await settle();
		expect(sent().map((input) => 'clickCount' in input && input.clickCount)).toEqual([
			1, 1, 2, 2, 1, 1,
		]);
	});

	it('still delivers the last move when the host is busy with a frame, before the click', async () => {
		const slow = Promise.withResolvers<BrowserRelayFrame>();
		relayFrame.mockReturnValue(slow.promise);
		await open();
		for (let x = 1; x <= 30; x++)
			fireEvent.pointerMove(surface(), {
				...mouse,
				clientX: x,
				clientY: 9,
				button: -1,
				buttons: 0,
			});
		await settle();
		expect(sent()).toEqual([]);
		slow.resolve(frame);
		await settle();
		// One in flight and the newest after it: a slow link neither loses the end nor replays the path.
		expect(sent().map((input) => 'x' in input && input.x)).toEqual([1, 30]);

		fireEvent.pointerMove(surface(), { ...mouse, clientX: 31, clientY: 9, button: -1, buttons: 0 });
		fireEvent.pointerMove(surface(), {
			...mouse,
			clientX: 40,
			clientY: 50,
			button: -1,
			buttons: 0,
		});
		click(1000);
		await settle();
		expect(sent().slice(2)).toMatchObject([
			{ type: 'mouseMove', x: 31 },
			{ type: 'mouseMove', x: 40 },
			{ type: 'mouseDown', x: 40 },
			{ type: 'mouseUp', x: 40 },
		]);
	});

	it('drops a waiting move when the view is given a new lease', async () => {
		const { setActive } = await open();
		const slow = Promise.withResolvers<void>();
		relayInput.mockReturnValueOnce(slow.promise);
		for (const x of [1, 2])
			fireEvent.pointerMove(surface(), {
				...mouse,
				clientX: x,
				clientY: 9,
				button: -1,
				buttons: 1,
			});
		await settle();
		setActive(false);
		setActive(true);
		await settle();
		slow.resolve();
		await settle();
		expect(sent().map((input) => 'x' in input && input.x)).toEqual([1]);
	});

	it('ignores the side buttons, which the page would get as a left click', async () => {
		await open();
		fireEvent.pointerDown(surface(), { ...mouse, button: 3, buttons: 8 });
		fireEvent.pointerUp(surface(), { ...mouse, button: 3, buttons: 0 });
		await settle();
		expect(sent()).toEqual([]);
	});
});
