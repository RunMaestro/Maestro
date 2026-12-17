/**
 * @file stable-link.test.ts
 * @description The stable link relay client: what it sends to runmaestro.ai,
 * that the newest state wins, and when it retries.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../main/utils/fetchWithTimeout', () => ({
	fetchWithTimeout: vi.fn(),
}));

import { fetchWithTimeout } from '../../../main/utils/fetchWithTimeout';
import {
	REMOTE_CONTROL_STABLE_LINK_KEY,
	cancelStableLinkPublish,
	createStableLink,
	deleteStableLinkFromRelay,
	getLastStableLinkPublish,
	publishStableLink,
	readStableLink,
	resetStableLinkForTests,
	setStableLinkChangeListener,
	type StableLinkStore,
} from '../../../main/web-server/stable-link';
import { generateStableLinkConfig } from '../../../shared/stableLink';

const fetchMock = vi.mocked(fetchWithTimeout);

function makeStore(initial: Record<string, unknown> = {}): StableLinkStore {
	const data: Record<string, unknown> = { ...initial };
	return {
		get: vi.fn((key: string) => data[key]),
		set: vi.fn((key: string, value: unknown) => {
			data[key] = value;
		}),
	} as never;
}

function respond(status: number) {
	return { ok: status >= 200 && status < 300, status } as Response;
}

function sentBody(call: number) {
	return JSON.parse(String(fetchMock.mock.calls[call][1]?.body));
}

describe('stable link relay client', () => {
	const config = generateStableLinkConfig();
	let store: StableLinkStore;

	beforeEach(() => {
		vi.clearAllMocks();
		resetStableLinkForTests();
		delete process.env.MAESTRO_STABLE_LINK_BASE_URL;
		store = makeStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: config });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('does nothing while the stable link is off', async () => {
		await publishStableLink(makeStore(), 'https://a.trycloudflare.com');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('PUTs the origin and the write key, never anything else', async () => {
		fetchMock.mockResolvedValue(respond(200));
		const onChange = vi.fn();
		setStableLinkChangeListener(onChange);

		await publishStableLink(store, 'https://a.trycloudflare.com');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(`https://runmaestro.ai/api/relay/${config.slug}`);
		expect(init?.method).toBe('PUT');
		expect(sentBody(0)).toEqual({ key: config.key, origin: 'https://a.trycloudflare.com' });
		expect(getLastStableLinkPublish(config.slug)).toMatchObject({
			ok: true,
			origin: 'https://a.trycloudflare.com',
			error: null,
		});
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it('honors MAESTRO_STABLE_LINK_BASE_URL', async () => {
		process.env.MAESTRO_STABLE_LINK_BASE_URL = 'https://preview.example.dev';
		fetchMock.mockResolvedValue(respond(200));
		await publishStableLink(store, null);
		expect(fetchMock.mock.calls[0][0]).toBe(`https://preview.example.dev/api/relay/${config.slug}`);
	});

	it('skips a publish the relay already has', async () => {
		fetchMock.mockResolvedValue(respond(200));
		await publishStableLink(store, 'https://a.trycloudflare.com');
		await publishStableLink(store, 'https://a.trycloudflare.com');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('sends the newest state when one arrives mid-flight', async () => {
		let release!: (r: Response) => void;
		fetchMock
			.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)))
			.mockResolvedValue(respond(200));

		const first = publishStableLink(store, 'https://a.trycloudflare.com');
		const second = publishStableLink(store, null);
		release(respond(200));
		await Promise.all([first, second]);

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sentBody(1).origin).toBeNull();
		expect(getLastStableLinkPublish(config.slug)?.origin).toBeNull();
	});

	it('retries a network failure, then succeeds', async () => {
		vi.useFakeTimers();
		fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(respond(200));

		const pending = publishStableLink(store, 'https://a.trycloudflare.com');
		await vi.runAllTimersAsync();
		await pending;

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(getLastStableLinkPublish(config.slug)?.ok).toBe(true);
	});

	it('gives up after the last retry and reports the error', async () => {
		vi.useFakeTimers();
		fetchMock.mockRejectedValue(new Error('offline'));

		const pending = publishStableLink(store, 'https://a.trycloudflare.com');
		await vi.runAllTimersAsync();
		await pending;

		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(getLastStableLinkPublish(config.slug)).toMatchObject({
			ok: false,
			error: expect.stringMatching(/Could not reach runmaestro.ai/),
		});
	});

	it('does not retry a refusal', async () => {
		fetchMock.mockResolvedValue(respond(403));
		await publishStableLink(store, 'https://a.trycloudflare.com');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getLastStableLinkPublish(config.slug)?.error).toMatch(/another install owns/);
	});

	it('stops a pending retry when the link is turned off', async () => {
		vi.useFakeTimers();
		fetchMock.mockRejectedValue(new Error('offline'));

		const pending = publishStableLink(store, 'https://a.trycloudflare.com');
		await vi.advanceTimersByTimeAsync(0);
		cancelStableLinkPublish();
		await vi.runAllTimersAsync();
		await pending;

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('counts a link the relay no longer knows as deleted', async () => {
		fetchMock.mockResolvedValueOnce(respond(404));
		expect(await deleteStableLinkFromRelay(config)).toEqual({ ok: true, error: null });
		expect(fetchMock.mock.calls[0][1]?.method).toBe('DELETE');
		expect(sentBody(0)).toEqual({ key: config.key });
	});

	it('reports a delete that could not reach the relay', async () => {
		fetchMock.mockRejectedValueOnce(new Error('offline'));
		const result = await deleteStableLinkFromRelay(config);
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/Could not reach/);
	});

	it('creates, stores, and reads back an identity', () => {
		const empty = makeStore();
		const created = createStableLink(empty);
		expect(readStableLink(empty)).toEqual(created);
		expect(
			readStableLink(makeStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: 'x' } }))
		).toBeNull();
	});
});
