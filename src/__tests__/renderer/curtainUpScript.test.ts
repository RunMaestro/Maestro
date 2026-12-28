/**
 * curtain-up.js hangs the launch curtain on a cold start of the primary window
 * only, opens it when the splash calls, and takes it away on its own if the
 * app never gets that far.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const repoFile = (rel: string) => readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');
const script = repoFile('src/renderer/public/curtain-up.js');
const root = document.documentElement;

function boot(search = ''): void {
	window.history.replaceState(null, '', `/${search}`);
	document.body.innerHTML = '<div id="launch-curtain"></div>';
	new Function(script)();
}

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
	vi.useRealTimers();
	root.classList.remove('curtain-up-launch', 'curtain-up-raising', 'quick-chat-window');
	delete (window as { __raiseLaunchCurtain?: () => void }).__raiseLaunchCurtain;
	window.localStorage.clear();
	window.sessionStorage.clear();
	window.history.replaceState(null, '', '/');
	document.body.innerHTML = '';
});

const raise = () =>
	(window as unknown as { __raiseLaunchCurtain: () => void }).__raiseLaunchCurtain();

describe('curtain-up.js', () => {
	it('hangs the curtain on a cold start and opens it when the splash calls', () => {
		boot();
		expect(root.classList.contains('curtain-up-launch')).toBe(true);
		raise();
		expect(root.classList.contains('curtain-up-raising')).toBe(true);
		vi.advanceTimersByTime(1600);
		expect(document.getElementById('launch-curtain')).toBeNull();
		expect(root.classList.contains('curtain-up-launch')).toBe(false);
	});

	it.each(['?windowId=w2', '?quickChat', '?cadenzaHud', '?floatingWidget=gauge'])(
		'never hangs in a %s window',
		(search) => {
			boot(search);
			expect(root.classList.contains('curtain-up-launch')).toBe(false);
		}
	);

	it('stays off when the setting is off', () => {
		window.localStorage.setItem('maestro:curtainUpAtLaunch', 'false');
		boot();
		expect(root.classList.contains('curtain-up-launch')).toBe(false);
	});

	it('does not hang again on a renderer reload', () => {
		boot();
		root.classList.remove('curtain-up-launch');
		boot();
		expect(root.classList.contains('curtain-up-launch')).toBe(false);
	});

	it('takes the curtain away on its own when the app never says it is ready', () => {
		boot();
		vi.advanceTimersByTime(20000);
		expect(document.getElementById('launch-curtain')).toBeNull();
		expect(root.classList.contains('curtain-up-launch')).toBe(false);
	});

	it('loads in <head> after window-mode.js, and the splash raises it as it fades', () => {
		const html = repoFile('src/renderer/index.html').replace(/<!--[\s\S]*?-->/g, '');
		const head = html.slice(0, html.indexOf('</head>'));
		expect(head.indexOf('<script src="./curtain-up.js"></script>')).toBeGreaterThan(
			head.indexOf('<script src="./window-mode.js"></script>')
		);
		expect(html).toContain('<div id="launch-curtain" aria-hidden="true">');
		expect(repoFile('src/renderer/public/splash.js')).toContain('window.__raiseLaunchCurtain()');
	});
});
