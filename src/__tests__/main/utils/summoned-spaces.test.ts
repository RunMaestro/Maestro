/**
 * Summoned spaces tests.
 *
 * A floating window starts on ordinary desktops only, enters full-screen
 * spaces for a summon, and leaves them on the next active-space change. All
 * windows share one workspace subscription, taken with the first window and
 * dropped with the last. Off macOS nothing is subscribed. The process type is
 * never transformed (that hides the Dock and the main window).
 */

import { EventEmitter } from 'events';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { subscriptions, platform } = vi.hoisted(() => ({
	/** Live workspace-notification subscriptions, by id. */
	subscriptions: new Map<number, { event: string; callback: () => void }>(),
	platform: { mac: true },
}));

vi.mock('electron', () => {
	let nextId = 1;
	return {
		systemPreferences: {
			subscribeWorkspaceNotification: (event: string, callback: () => void) => {
				const id = nextId++;
				subscriptions.set(id, { event, callback });
				return id;
			},
			unsubscribeWorkspaceNotification: (id: number) => {
				subscriptions.delete(id);
			},
		},
	};
});

vi.mock('../../../shared/platformDetection', () => ({
	isMacOS: () => platform.mac,
	isWindows: () => false,
	isLinux: () => !platform.mac,
}));

class MockWindow extends EventEmitter {
	destroyed = false;
	setVisibleOnAllWorkspaces = vi.fn();
	isDestroyed = () => this.destroyed;
	close() {
		this.destroyed = true;
		this.emit('closed');
	}
}

type SpacesModule = typeof import('../../../main/utils/summoned-spaces');

async function freshModule(): Promise<SpacesModule> {
	vi.resetModules();
	return import('../../../main/utils/summoned-spaces');
}

function follow(mod: SpacesModule, win: MockWindow) {
	return mod.followSpacesWhenSummoned(win as unknown as Electron.BrowserWindow);
}

/** The full-screen flag of the window's most recent space change. */
function joinsFullScreen(win: MockWindow): boolean {
	const calls = win.setVisibleOnAllWorkspaces.mock.calls;
	const [visible, opts] = calls[calls.length - 1];
	expect(visible).toBe(true);
	expect(opts.skipTransformProcessType).toBe(true);
	return opts.visibleOnFullScreen;
}

function changeActiveSpace() {
	for (const { event, callback } of subscriptions.values()) {
		if (event === 'NSWorkspaceActiveSpaceDidChangeNotification') callback();
	}
}

describe('followSpacesWhenSummoned', () => {
	beforeEach(() => {
		subscriptions.clear();
		platform.mac = true;
	});

	it('starts on ordinary desktops only, and joins full-screen spaces for a summon', async () => {
		const mod = await freshModule();
		const win = new MockWindow();
		const spaces = follow(mod, win);
		expect(joinsFullScreen(win)).toBe(false);

		spaces.summon();
		expect(joinsFullScreen(win)).toBe(true);
	});

	it('drops every window out of full-screen spaces when the active space changes', async () => {
		const mod = await freshModule();
		const a = new MockWindow();
		const b = new MockWindow();
		follow(mod, a).summon();
		follow(mod, b).summon();

		changeActiveSpace();
		expect(joinsFullScreen(a)).toBe(false);
		expect(joinsFullScreen(b)).toBe(false);
	});

	it('shares one subscription and drops it with the last window', async () => {
		const mod = await freshModule();
		const a = new MockWindow();
		const b = new MockWindow();
		follow(mod, a);
		follow(mod, b);
		expect(subscriptions.size).toBe(1);

		a.close();
		expect(subscriptions.size).toBe(1);
		b.close();
		expect(subscriptions.size).toBe(0);

		// A closed window is left alone by a later space change.
		const calls = a.setVisibleOnAllWorkspaces.mock.calls.length;
		follow(mod, new MockWindow());
		changeActiveSpace();
		expect(a.setVisibleOnAllWorkspaces.mock.calls.length).toBe(calls);
	});

	it('subscribes to nothing off macOS', async () => {
		platform.mac = false;
		const mod = await freshModule();
		const win = new MockWindow();
		follow(mod, win).summon();
		expect(subscriptions.size).toBe(0);
		expect(joinsFullScreen(win)).toBe(true);
	});
});
