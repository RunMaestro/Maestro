// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPairingPage } from '../../../../main/lite/pairing/host-ui';

const ipc = vi.hoisted(() => ({
	invoke: vi.fn(),
}));

vi.mock('electron', () => ({
	ipcRenderer: {
		invoke: ipc.invoke,
	},
}));

describe('Host pairing UI for Federation station grants', () => {
	let ready: EventListener | undefined;
	let windowListeners: Array<[string, EventListenerOrEventListenerObject]>;
	let documentListeners: Array<[string, EventListenerOrEventListenerObject]>;

	beforeEach(() => {
		vi.resetModules();
		ipc.invoke.mockReset();
		ready = undefined;
		windowListeners = [];
		documentListeners = [];
		Element.prototype.scrollIntoView = vi.fn();
		const addWindow = window.addEventListener.bind(window);
		vi.spyOn(window, 'addEventListener').mockImplementation((name, handler, options) => {
			if (name === 'DOMContentLoaded') ready = handler as EventListener;
			else {
				windowListeners.push([name, handler]);
				addWindow(name, handler, options);
			}
		});
		const addDocument = document.addEventListener.bind(document);
		vi.spyOn(document, 'addEventListener').mockImplementation((name, handler, options) => {
			documentListeners.push([name, handler]);
			addDocument(name, handler, options);
		});
	});

	afterEach(() => {
		window.dispatchEvent(new Event('unload'));
		for (const [name, handler] of documentListeners) document.removeEventListener(name, handler);
		for (const [name, handler] of windowListeners) window.removeEventListener(name, handler);
		vi.restoreAllMocks();
	});

	async function mountHostPage(hostState: Record<string, unknown>): Promise<void> {
		ipc.invoke.mockImplementation(async () => hostState);
		document.body.innerHTML = new DOMParser().parseFromString(
			hostPairingPage,
			'text/html'
		).body.innerHTML;
		await import('../../../../main/lite/pairing/host-preload');
		ready?.(new Event('DOMContentLoaded'));
	}

	it('renders Federation station wording and Federation badge for federation requests and paired devices', async () => {
		const expiresAt = Date.now() + 60_000;
		await mountHostPage({
			enabled: true,
			direct: {
				enabled: true,
				ready: true,
				checking: false,
				message: 'On',
				origin: 'http://100.64.0.1:56036',
			},
			advertising: false,
			requests: [
				{
					requestId: 'req-fed',
					clientName: 'Hub Laptop',
					endpoint: 'http://100.64.0.1:56036',
					purpose: 'federation',
					state: 'awaiting-host',
					expiresAt,
				},
			],
			devices: [
				{ id: 'dev-fed', name: 'Hub Laptop', createdAt: Date.now(), purpose: 'federation' },
				{ id: 'dev-lite', name: 'Phone Lite', createdAt: Date.now() },
			],
			interfaces: [],
			lanInterfaces: [],
			endpoints: [],
			name: 'Workstation',
		});

		await vi.waitFor(() => {
			const title = document.getElementById('request-title-req-fed');
			expect(title?.textContent).toBe(
				'Hub Laptop wants to link this computer as a Federation station'
			);
		});

		const reqBadge = document.querySelector('#requests .badge[data-tone="federation"]');
		expect(reqBadge?.textContent).toBe('Federation');

		const deviceItems = [...document.querySelectorAll('#paired-devices li')];
		expect(deviceItems).toHaveLength(2);
		expect(deviceItems[0].querySelector('.badge[data-tone="federation"]')?.textContent).toBe(
			'Federation'
		);
		expect(deviceItems[1].querySelector('.badge[data-tone="federation"]')).toBeNull();
	});

	it('keeps existing Lite pairing copy unchanged when purpose is omitted', async () => {
		const expiresAt = Date.now() + 60_000;
		await mountHostPage({
			enabled: true,
			direct: {
				enabled: true,
				ready: true,
				checking: false,
				message: 'On',
				origin: 'http://100.64.0.1:56036',
			},
			advertising: false,
			requests: [
				{
					requestId: 'req-lite',
					clientName: 'Phone Lite',
					endpoint: 'http://100.64.0.1:56036',
					state: 'awaiting-host',
					expiresAt,
				},
			],
			devices: [],
			interfaces: [],
			lanInterfaces: [],
			endpoints: [],
			name: 'Workstation',
		});

		await vi.waitFor(() => {
			const title = document.getElementById('request-title-req-lite');
			expect(title?.textContent).toBe('Phone Lite wants to connect');
		});
		expect(document.querySelector('#requests .badge[data-tone="federation"]')).toBeNull();
	});
});
