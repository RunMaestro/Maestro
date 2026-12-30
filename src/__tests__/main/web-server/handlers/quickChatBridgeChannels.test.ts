/**
 * Quick Chat over the web interface. The allowlist is an exact inventory, so
 * every channel the controller registers is either on it or excluded here with
 * a reason. A new one fails this test until someone decides.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
} from '../../../../main/web-server/handlers/bridgeDenyList';

const DESKTOP_ONLY: Record<string, string> = {
	'quickChat:window': 'shows and hides a window on the desktop',
	'quickChat:getPinned': 'state of the desktop window',
	'quickChat:setPinned': 'floats the desktop window',
	'quickChat:getFontScale': 'text zoom of the desktop window; a browser keeps its own',
	'quickChat:setFontScale': 'text zoom of the desktop window; a browser keeps its own',
	'quickChat:setLayout': 'sizes the desktop window',
	'quickChat:setCompactHeight': 'sizes the desktop window',
	'quickChat:setFullView': 'sizes the desktop window',
	'quickChat:getRecent': 'read by the engine, which runs in the desktop app',
	'quickChat:saveRecent': 'reported by the engine',
	'quickChat:snapshot': 'reported by the engine; a browser could forge the chat',
};

describe('quickChat channels over the web bridge', () => {
	const source = fs.readFileSync(
		path.join(__dirname, '../../../../main/quick-chat/quick-chat-controller.ts'),
		'utf-8'
	);
	const channels = [
		...new Set(
			[...source.matchAll(/ipcMain\.(?:handle|on)\(\s*'(quickChat:\w+)'/g)].map((m) => m[1])
		),
	].sort();

	it('accounts for every channel', () => {
		const allowed = channels.filter(isRemoteMethodAllowed);
		expect(allowed).toEqual(['quickChat:command', 'quickChat:getRecents', 'quickChat:getSnapshot']);
		expect(channels.filter((c) => !allowed.includes(c))).toEqual(Object.keys(DESKTOP_ONLY).sort());
	});

	it('tells a browser that the chat changed, without sending the chat', () => {
		expect(isRemoteEventAllowed('quickChat:snapshotChanged')).toBe(true);
		expect(isRemoteEventAllowed('quickChat:snapshot')).toBe(false);
	});
});
