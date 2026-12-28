vi.mock('../../../main/plugins/plugin-scan', async () => await import('../../helpers/pluginScan'));
/**
 * @file plugin-manager-verify.test.ts
 * @description Refresh-time authorization gate. When a `verifyRecord` seam is
 * injected, an enabled, runnable code-tier plugin whose consented authorization
 * no longer matches the bytes on disk (or was removed) is force-DISABLED by
 * refresh, even though its enable toggle says on. The seam only force-disables,
 * is scoped to runnable code-tier records (tier-0/data-only is never gated), and
 * is absent by default (the enable toggle + consent govern).
 *
 * Real temp dir + real fs; the plugin data dir is redirected via MAESTRO_USER_DATA
 * (honored by plugin-store-main ahead of Electron's app.getPath); electron is
 * mocked so importing the module never touches the (absent) runtime.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

vi.mock('electron', async () => (await import('../../helpers/mockElectron')).createMockElectron());

import {
	PluginManager,
	type PluginManagerDeps,
	type PluginSandboxLifecycle,
} from '../../../main/plugins/plugin-manager';
import { pluginsDir, readPluginState } from '../../../main/plugins/plugin-store-main';
import type { PluginRecord } from '../../../shared/plugins/plugin-registry';
import type { PermissionGrant } from '../../../shared/plugins/permissions';
import { packPluginArchive } from '../../../shared/plugins/plugin-archive';
import {
	AuthorizationStore,
	shouldDisablePluginForVerifyResult,
} from '../../../main/plugins/authorization-ledger';
import { pluginIdentity } from '../../../main/plugins/plugin-identity';
import { makeSigningKeys, signPluginDir } from './plugin-signing-helper';

// FC1 Option-B gate: code only RUNS with a trusted signature. Tests asserting a
// sandbox START sign their fixture with this key and register it as trusted.
const signingKeys = makeSigningKeys();

/** Materialize a plugin folder directly under the plugins data dir. */
function writePlugin(id: string, tier: 0 | 1, contributes?: Record<string, unknown>): void {
	const dir = path.join(pluginsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const manifest: Record<string, unknown> = {
		id,
		name: id,
		version: '1.0.0',
		tier,
		maestro: { minHostApi: '1.0.0' },
		...(tier >= 1 ? { entry: 'main.js' } : {}),
		...(contributes ? { contributes } : {}),
	};
	fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
	if (tier >= 1) fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = { activate() {} };');
}

function writePanelPlugin(id: string): void {
	const dir = path.join(pluginsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const manifest = {
		id,
		name: id,
		version: '1.0.0',
		tier: 1,
		maestro: { minHostApi: '1.0.0' },
		entry: 'main.js',
		permissions: [{ capability: 'ui:panel', reason: 'Render a sandboxed panel.' }],
		contributes: {
			panels: [{ id: 'board', title: 'Board', entry: 'panel.html', placement: 'left' }],
		},
	};
	fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
	fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = { activate() {} };');
	fs.writeFileSync(path.join(dir, 'panel.html'), '<p>panel-safe</p>');
}

function tarOctal(value: number, length: number): string {
	const octal = value.toString(8);
	return `${octal.padStart(length - 1, '0')}\0`;
}

function writeTarHeader(name: string, size: number, typeFlag = '0', linkName = ''): Buffer {
	const header = Buffer.alloc(512, 0);
	header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
	header.write(tarOctal(0o644, 8), 100, 8, 'ascii');
	header.write(tarOctal(0, 8), 108, 8, 'ascii');
	header.write(tarOctal(0, 8), 116, 8, 'ascii');
	header.write(tarOctal(size, 12), 124, 12, 'ascii');
	header.write(tarOctal(0, 12), 136, 12, 'ascii');
	header.fill(' ', 148, 156);
	header.write(typeFlag, 156, 1, 'ascii');
	if (linkName) header.write(linkName, 157, Math.min(Buffer.byteLength(linkName), 100), 'utf8');
	header.write('ustar\0', 257, 6, 'ascii');
	header.write('00', 263, 2, 'ascii');
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(tarOctal(checksum, 8), 148, 8, 'ascii');
	return header;
}

function writeTgzArchive(
	outPath: string,
	entries: Array<{ name: string; content?: string; typeFlag?: string; linkName?: string }>
): void {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const bytes = Buffer.from(entry.content ?? '', 'utf8');
		const size = entry.typeFlag === '1' || entry.typeFlag === '2' ? 0 : bytes.length;
		chunks.push(writeTarHeader(entry.name, size, entry.typeFlag ?? '0', entry.linkName ?? ''));
		if (size > 0) {
			chunks.push(bytes);
			const padding = (512 - (bytes.length % 512)) % 512;
			if (padding > 0) chunks.push(Buffer.alloc(padding, 0));
		}
	}
	chunks.push(Buffer.alloc(1024, 0));
	fs.writeFileSync(outPath, zlib.gzipSync(Buffer.concat(chunks)));
}

function manager(deps: Partial<PluginManagerDeps> = {}): PluginManager {
	return new PluginManager({ isEnabled: () => true, ...deps });
}

function recordOf(m: PluginManager, id: string): PluginRecord | undefined {
	return m.getRegistry().records.find((r) => r.id === id);
}

/** Corrupt a plugin's signature so verifyPluginSignature resolves to 'invalid'. */
function tamperSignature(id: string): void {
	fs.writeFileSync(path.join(pluginsDir(), id, 'signature.json'), 'not json');
}

/** Discover + enable a tier-1 plugin so it is runnable for the gate to apply. */
async function enableTier1(m: PluginManager, id: string): void {
	await m.refresh(); // discover (tier-1 lands disabled by default)
	await m.setEnabled(id, true); // user consent toggle -> persisted
}

let workDir: string;
let prevUserData: string | undefined;

beforeEach(() => {
	prevUserData = process.env.MAESTRO_USER_DATA;
	workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-verify-'));
	process.env.MAESTRO_USER_DATA = path.join(workDir, 'userData');
});

afterEach(() => {
	if (prevUserData === undefined) delete process.env.MAESTRO_USER_DATA;
	else process.env.MAESTRO_USER_DATA = prevUserData;
	fs.rmSync(workDir, { recursive: true, force: true });
});

describe('PluginManager identity verification', () => {
	it('rejects setEnabled after a same-signer code update until fresh consent binds the new identity', async () => {
		const id = 'relay';
		writePlugin(id, 1);
		const installedDir = path.join(pluginsDir(), id);
		const manifestPath = path.join(installedDir, 'plugin.json');
		const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
		manifest.permissions = [{ capability: 'agents:dispatch', scope: 'CONFIGURE_IN_MAESTRO' }];
		fs.writeFileSync(manifestPath, JSON.stringify(manifest));
		signPluginDir(installedDir, signingKeys);
		const trustedKeys = [signingKeys.publicKeyB64];
		const authStore = new AuthorizationStore({
			seal: { available: () => false, seal: () => Buffer.alloc(0), unseal: () => '' },
			anchor: { available: () => false, read: () => null, write: () => {}, clear: () => {} },
			ledgerPath: path.join(workDir, 'authorization-ledger'),
		});
		const m = manager({
			trustedKeys: () => trustedKeys,
			verifyRecord: (record) => {
				const identity = pluginIdentity(record.source, trustedKeys);
				if (!identity) return { disable: true };
				const requested = (record.manifest?.permissions ?? []).map((p) => p.capability);
				return {
					disable: shouldDisablePluginForVerifyResult(
						authStore.verify(record.id, identity, requested)
					),
				};
			},
		});
		await m.refresh();
		const oldIdentity = pluginIdentity(installedDir, trustedKeys);
		if (!oldIdentity) throw new Error('test plugin identity missing');
		authStore.mint(
			id,
			[{ capability: 'agents:dispatch', scope: 'obsidian-agent', grantedAt: 1, unattended: true }],
			oldIdentity
		);
		await m.setEnabled(id, true);
		expect(recordOf(m, id)?.enabled).toBe(true);

		const source = path.join(workDir, 'relay-next');
		fs.cpSync(installedDir, source, { recursive: true });
		const nextManifestPath = path.join(source, 'plugin.json');
		const nextManifest = JSON.parse(fs.readFileSync(nextManifestPath, 'utf8')) as Record<
			string,
			unknown
		>;
		nextManifest.version = '1.0.1';
		fs.writeFileSync(nextManifestPath, JSON.stringify(nextManifest));
		fs.writeFileSync(
			path.join(source, 'main.js'),
			'module.exports = { activate() { return "next"; } };'
		);
		signPluginDir(source, signingKeys);
		await m.update(source);
		expect(recordOf(m, id)?.signature?.status).toBe('trusted');
		expect(recordOf(m, id)?.enabled).toBe(false);
		expect(authStore.isEnabled(id)).toBe(true); // old grant still exists
		await m.setEnabled(id, false); // operator leaves the updated plugin off
		await expect(m.setEnabled(id, true)).rejects.toThrow('PluginNotAuthorized');
		expect(recordOf(m, id)?.enabled).toBe(false);
		expect(readPluginState().plugins[id].enabled).toBe(false);
		expect(m.getActiveRecords().some((record) => record.id === id)).toBe(false);

		const nextIdentity = pluginIdentity(installedDir, trustedKeys);
		if (!nextIdentity) throw new Error('updated plugin identity missing');
		expect(nextIdentity.signerKey).toBe(oldIdentity.signerKey);
		expect(nextIdentity.contentHash).not.toBe(oldIdentity.contentHash);
		// This mint stands in for the separately tested protected consent flow.
		authStore.mint(
			id,
			[{ capability: 'agents:dispatch', scope: 'obsidian-agent', grantedAt: 2, unattended: true }],
			nextIdentity
		);
		await m.setEnabled(id, true);
		expect(recordOf(m, id)?.enabled).toBe(true);
	});

	it('force-disables an enabled code-tier plugin the gate rejects', async () => {
		let authorized = true;
		const verifyRecord = vi.fn(() => ({ disable: !authorized }));
		const m = manager({ verifyRecord });
		writePlugin('demo', 1);
		await enableTier1(m, 'demo');

		authorized = false;
		await m.refresh(); // now enabled + runnable -> gate consulted
		expect(verifyRecord).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'demo' }),
			expect.anything()
		);
		expect(recordOf(m, 'demo')?.enabled).toBe(false);
		expect(m.getActiveRecords().some((r) => r.id === 'demo')).toBe(false);
	});

	it('leaves an enabled plugin running when the gate accepts it', async () => {
		const m = manager({ verifyRecord: () => ({ disable: false }) });
		writePlugin('demo', 1);
		await enableTier1(m, 'demo');

		await m.refresh();
		expect(recordOf(m, 'demo')?.enabled).toBe(true);
		expect(m.getActiveRecords().some((r) => r.id === 'demo')).toBe(true);
	});

	it('does not gate when no verifyRecord seam is injected (current behavior)', async () => {
		const m = manager();
		writePlugin('demo', 1);
		await enableTier1(m, 'demo');

		await m.refresh();
		expect(recordOf(m, 'demo')?.enabled).toBe(true);
	});

	it('never gates a tier-0 data-only plugin (not runnable code)', async () => {
		const verifyRecord = vi.fn(() => ({ disable: true }));
		const m = manager({ verifyRecord });
		writePlugin('data', 0); // tier-0 auto-enables on discovery

		await m.refresh();
		expect(verifyRecord).not.toHaveBeenCalled();
		expect(recordOf(m, 'data')?.enabled).toBe(true);
	});

	it('does not consult the gate for a disabled plugin', async () => {
		const verifyRecord = vi.fn(() => ({ disable: true }));
		const m = manager({ verifyRecord });
		writePlugin('demo', 1);
		await m.refresh(); // tier-1 stays disabled by default; never enabled

		expect(verifyRecord).not.toHaveBeenCalled();
		expect(recordOf(m, 'demo')?.enabled).toBe(false);
	});

	it('excludes an invalid-signature code plugin from active records + contributions, with no gate', async () => {
		const m = manager(); // no verifyRecord injected at all
		const theme = { id: 'midnight', name: 'Midnight', mode: 'dark', colors: { bg: '#000' } };
		writePlugin('demo', 1, { themes: [theme] });
		await enableTier1(m, 'demo');
		await m.refresh();
		// Positive control: a valid, enabled plugin DOES contribute its theme, so a
		// later absence proves the exclusion, not a dropped (invalid) fixture.
		expect(m.getActiveRecords().some((r) => r.id === 'demo')).toBe(true);
		expect(m.getContributions().themes.some((t) => t.pluginId === 'demo')).toBe(true);

		tamperSignature('demo'); // signature now resolves to 'invalid'
		await m.refresh();
		expect(recordOf(m, 'demo')?.signature?.status).toBe('invalid');
		// Tampered code is inert via the central active filter, regardless of toggle.
		expect(m.getActiveRecords().some((r) => r.id === 'demo')).toBe(false);
		expect(m.getContributions().themes.some((t) => t.pluginId === 'demo')).toBe(false);
	});

	it('keeps an invalid-signature plugin inert even when toggled back on (no setEnabled bypass)', async () => {
		const m = manager();
		const theme = { id: 'midnight', name: 'Midnight', mode: 'dark', colors: { bg: '#000' } };
		writePlugin('demo', 1, { themes: [theme] });
		await enableTier1(m, 'demo');
		tamperSignature('demo');
		await m.refresh();

		await m.setEnabled('demo', true); // try to re-activate the tampered plugin directly
		expect(m.getActiveRecords().some((r) => r.id === 'demo')).toBe(false);
		expect(m.getContributions().themes.some((t) => t.pluginId === 'demo')).toBe(false);
	});

	it('only reads panel HTML for enabled, untampered plugins with a ui:panel grant', async () => {
		const grants = new Map<string, PermissionGrant[]>();
		const m = manager({ getGrants: (id) => grants.get(id) ?? [] });
		writePanelPlugin('paneler');

		await m.refresh();
		expect(recordOf(m, 'paneler')?.enabled).toBe(false);
		expect(m.getPanelHtml('paneler/board')).toBeNull();

		await m.setEnabled('paneler', true);
		expect(recordOf(m, 'paneler')?.enabled).toBe(true);
		expect(m.getPanelHtml('paneler/board')).toBeNull();

		grants.set('paneler', [{ capability: 'ui:panel', grantedAt: 1 }]);
		await m.refresh();
		expect(m.getPanelHtml('paneler/board')).toBe('<p>panel-safe</p>');

		tamperSignature('paneler');
		await m.refresh();
		expect(recordOf(m, 'paneler')?.signature?.status).toBe('invalid');
		expect(m.getPanelHtml('paneler/board')).toBeNull();
	});

	it('installs and starts a CLI-packed plugin archive with nested runtime assets', async () => {
		const source = path.join(workDir, 'packed-plugin');
		fs.mkdirSync(path.join(source, 'assets', 'nested'), { recursive: true });
		const manifest = {
			id: 'packed.archive',
			name: 'Packed Archive',
			version: '1.0.0',
			tier: 1,
			maestro: { minHostApi: '1.7.0' },
			entry: 'main.js',
			permissions: [{ capability: 'notifications:toast' }],
		};
		fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify(manifest));
		fs.writeFileSync(
			path.join(source, 'main.js'),
			'module.exports = { activate() { return "ok"; } };\n'
		);
		fs.writeFileSync(path.join(source, 'assets', 'nested', 'runtime.txt'), 'runtime-asset');
		fs.mkdirSync(path.join(source, 'node_modules', 'unsigned-dep'), { recursive: true });
		fs.writeFileSync(path.join(source, 'node_modules', 'unsigned-dep', 'index.js'), 'leak');
		// Sign BEFORE packing: the shared exclusion policy keeps node_modules out
		// of both the signed set and the archive, so the install verifies trusted.
		signPluginDir(source, signingKeys);

		const running = new Set<string>();
		const starts: Array<{ id: string; pluginDir: string; entry: string }> = [];
		const sandbox: PluginSandboxLifecycle = {
			start: (id, pluginDir, entry) => {
				running.add(id);
				starts.push({ id, pluginDir, entry });
			},
			stop: (id) => {
				running.delete(id);
			},
			stopAll: () => {
				running.clear();
			},
			isRunning: (id) => running.has(id),
			runningIds: () => [...running],
			invokeCommand: () => false,
			invokeTool: () => Promise.reject(new Error('not wired')),
		};
		const m = manager({ sandbox, trustedKeys: () => [signingKeys.publicKeyB64] });

		const archivePath = path.join(workDir, 'packed-archive.tgz');
		await packPluginArchive(source, archivePath);
		const installed = await m.install(archivePath);
		expect(installed.success).toBe(true);
		expect(recordOf(m, 'packed.archive')?.enabled).toBe(false);
		const installedRoot = path.join(pluginsDir(), 'packed.archive');
		expect(
			fs.readFileSync(path.join(installedRoot, 'assets', 'nested', 'runtime.txt'), 'utf8')
		).toBe('runtime-asset');
		expect(fs.existsSync(path.join(installedRoot, 'node_modules'))).toBe(false);

		await m.setEnabled('packed.archive', true);
		expect(starts).toEqual([{ id: 'packed.archive', pluginDir: installedRoot, entry: 'main.js' }]);
	});

	it('rejects unsafe packed plugin archives and cleans extraction staging', async () => {
		const cases: Array<{
			name: string;
			entries: Array<{ name: string; content?: string; typeFlag?: string; linkName?: string }>;
			error: RegExp;
		}> = [
			{
				name: 'traversal',
				entries: [{ name: '../evil.txt', content: 'x' }],
				error: /unsafe archive path/,
			},
			{
				name: 'absolute',
				entries: [{ name: '/abs/plugin.json', content: '{}' }],
				error: /unsafe archive path/,
			},
			{
				name: 'windows-absolute',
				entries: [{ name: 'C:/abs/plugin.json', content: '{}' }],
				error: /unsafe archive path/,
			},
			{
				name: 'symlink',
				entries: [{ name: 'link', typeFlag: '2', linkName: 'plugin.json' }],
				error: /link entries are not allowed/,
			},
			{
				name: 'hardlink',
				entries: [{ name: 'link', typeFlag: '1', linkName: 'plugin.json' }],
				error: /link entries are not allowed/,
			},
		];
		writePlugin('archive-survivor', 1);
		const m = manager();
		await m.refresh();
		const survivor = path.join(pluginsDir(), 'archive-survivor', 'plugin.json');
		const original = fs.readFileSync(survivor);

		for (const c of cases) {
			const archivePath = path.join(workDir, `${c.name}.tgz`);
			writeTgzArchive(archivePath, c.entries);
			await expect(m.update(archivePath)).rejects.toThrow(c.error);
			expect(fs.readFileSync(survivor)).toEqual(original);
			const result = await m.install(archivePath);
			expect(result.success, c.name).toBe(false);
			expect(result.error, c.name).toMatch(c.error);
			const stagingLeftovers = fs.existsSync(pluginsDir())
				? fs.readdirSync(pluginsDir()).filter((entry) => entry.startsWith('__extract-'))
				: [];
			expect(stagingLeftovers, c.name).toEqual([]);
		}
	});
	it.each(['checksum', 'end', 'padding'])(
		'rejects corrupt tar %s through update without changing installed bytes',
		async (fault) => {
			writePlugin('archive-survivor', 1);
			const m = manager();
			await m.refresh();
			const survivor = path.join(pluginsDir(), 'archive-survivor', 'plugin.json');
			const original = fs.readFileSync(survivor);
			const archive = path.join(workDir, 'bad-checksum.tgz');
			writeTgzArchive(archive, [{ name: 'plugin.json', content: '{}' }]);
			let tar = zlib.gunzipSync(fs.readFileSync(archive));
			if (fault === 'checksum') tar[0] ^= 1;
			if (fault === 'end') tar = tar.subarray(0, tar.length - 1024);
			if (fault === 'padding') tar[514] = 1;
			fs.writeFileSync(archive, zlib.gzipSync(tar));
			await expect(m.update(archive)).rejects.toThrow(/tar checksum|truncated|padding/);
			expect(fs.readFileSync(survivor)).toEqual(original);
		}
	);
});
