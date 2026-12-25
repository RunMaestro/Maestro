/**
 * @file Session-event followers survive a voice-service rebuild.
 *
 * The floor and the paired-device transport subscribe once, at boot, before any
 * service exists. A provider change rebuilds the service and drops its own
 * subscribers, so the followers must be re-attached to every new instance.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceEvent } from '../../../shared/acappella/protocol';

type Listener = (event: VoiceEvent) => void;

const built = vi.hoisted(() => ({ instances: [] as FakeService[] }));

class FakeService {
	readonly listeners = new Set<Listener>();
	disposed = false;
	constructor(_options: unknown) {
		built.instances.push(this);
	}
	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	emit(event: VoiceEvent): void {
		for (const listener of this.listeners) listener(event);
	}
	async dispose(): Promise<void> {
		this.disposed = true;
	}
}

vi.mock('../../../main/acappella/voice-session-service', () => ({
	VoiceSessionService: FakeService,
}));

type AcappellaIndex = typeof import('../../../main/acappella');

function voiceEvent(type: VoiceEvent['type']): VoiceEvent {
	return { type, sessionId: 's', seq: 1, ts: 0 } as unknown as VoiceEvent;
}

async function loadIndex(): Promise<AcappellaIndex> {
	return import('../../../main/acappella');
}

describe('main/acappella subscribeToVoiceSession', () => {
	beforeEach(() => {
		built.instances.length = 0;
		vi.resetModules();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('delivers events from the first service and from a rebuilt one', async () => {
		const acappella = await loadIndex();
		const heard: string[] = [];
		acappella.subscribeToVoiceSession((event) => heard.push(event.type));

		await acappella.initVoiceSessionService({} as never);
		built.instances[0].emit(voiceEvent('listen-start'));

		await acappella.initVoiceSessionService({} as never);
		built.instances[1].emit(voiceEvent('listen-stop'));

		expect(heard).toEqual(['listen-start', 'listen-stop']);
		expect(built.instances[0].disposed).toBe(true);
	});

	it('stops delivering once unsubscribed, across a rebuild', async () => {
		const acappella = await loadIndex();
		const heard: string[] = [];
		const unsubscribe = acappella.subscribeToVoiceSession((event) => heard.push(event.type));

		await acappella.initVoiceSessionService({} as never);
		unsubscribe();
		await acappella.initVoiceSessionService({} as never);
		built.instances[1].emit(voiceEvent('listen-start'));

		expect(heard).toEqual([]);
	});
});
