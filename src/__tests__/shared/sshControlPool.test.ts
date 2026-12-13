import { describe, it, expect, vi } from 'vitest';
import {
	createSshControlPool,
	isStaleControlSocketError,
	MAX_SSH_CONTROL_PATH_BYTES,
	sshControlKey,
} from '../../shared/sshControlPool';
import {
	buildSshOptionArgs,
	hasUserControlMasterOptions,
	resolveSshOptions,
} from '../../shared/sshOptions';
import { buildSshConnectionArgs } from '../../shared/sshConnection';
import type { SshRemoteConfig } from '../../shared/types';

const makeConfig = (overrides: Partial<SshRemoteConfig> = {}): SshRemoteConfig => ({
	id: 'r1',
	name: 'Remote',
	host: 'dev.example.com',
	port: 22,
	username: 'alice',
	privateKeyPath: '~/.ssh/id_ed25519',
	enabled: true,
	...overrides,
});

describe('sshControlPool', () => {
	it('is strictly disabled on Windows', async () => {
		const mkdtempSync = vi.fn();
		const pool = createSshControlPool({
			isWindows: () => true,
			mkdtempSync,
		});
		expect(pool.isSupported()).toBe(false);
		expect(pool.getControlPath(makeConfig())).toBeUndefined();
		const seen: Array<string | undefined> = [];
		await pool.withControlPool(makeConfig(), async (cp) => {
			seen.push(cp);
			return { exitCode: 0, stdout: '', stderr: '' };
		});
		expect(seen).toEqual([undefined]);
		expect(mkdtempSync).not.toHaveBeenCalled();
	});

	it('respects user ControlMaster / ControlPath / ControlPersist overrides (case-insensitively)', () => {
		const pool = createSshControlPool({
			isWindows: () => false,
			tmpdir: () => '/tmp',
			mkdtempSync: () => '/tmp/mssh-abc123',
			chmodSync: vi.fn(),
			existsSync: () => true,
		});

		expect(hasUserControlMasterOptions({ controlmaster: 'no' })).toBe(true);
		expect(hasUserControlMasterOptions({ ControlPath: '/custom/sock' })).toBe(true);
		expect(hasUserControlMasterOptions({ CONTROLPERSIST: '10m' })).toBe(true);
		expect(hasUserControlMasterOptions({ ProxyCommand: 'tailcat x 22' })).toBe(false);

		expect(
			pool.getControlPath(makeConfig({ sshOptions: { ControlMaster: 'no' } }))
		).toBeUndefined();
		expect(
			pool.getControlPath(makeConfig({ sshOptions: { controlpath: '/tmp/user.sock' } }))
		).toBeUndefined();
		expect(
			pool.getControlPath(makeConfig({ sshOptions: { ControlPersist: '300s' } }))
		).toBeUndefined();

		const resolved = resolveSshOptions(
			{ controlmaster: 'no' },
			{ controlPath: '/tmp/mssh-abc123/s-1234' }
		);
		expect(resolved.controlmaster).toBe('no');
		expect(resolved.ControlPath).toBeUndefined();
	});

	it('creates a private 0700 temp dir and keeps socket paths <= 86 bytes even with long tmpdir', () => {
		const chmodSync = vi.fn();
		const mkdtempSync = vi.fn((prefix: string) => `${prefix}abcdef`);
		const longTmp =
			'/var/folders/12/very_long_macos_per_user_temp_directory_name_abcdef1234567890/T';
		const pool = createSshControlPool({
			isWindows: () => false,
			tmpdir: () => longTmp,
			mkdtempSync,
			chmodSync,
			existsSync: () => true,
		});

		const cp = pool.getControlPath(makeConfig());
		expect(cp).toBeDefined();
		// Fell back to /tmp so byte length stays strictly <= 86 bytes.
		expect(mkdtempSync).toHaveBeenCalledWith(expect.stringMatching(/^[/\\]tmp[/\\]mssh-$/));
		expect(chmodSync).toHaveBeenCalledWith(expect.any(String), 0o700);
		expect(Buffer.byteLength(cp!, 'utf8')).toBeLessThanOrEqual(MAX_SSH_CONTROL_PATH_BYTES);
	});

	it('keys sockets by user@host:port:privateKeyPath:sshConfigPath and options', () => {
		const a = sshControlKey(makeConfig({ username: 'alice', port: 22 }));
		const b = sshControlKey(makeConfig({ username: 'bob', port: 22 }));
		const c = sshControlKey(makeConfig({ username: 'alice', port: 2222 }));
		const d = sshControlKey(makeConfig({ username: 'alice', privateKeyPath: '~/.ssh/other' }));
		const e = sshControlKey(
			makeConfig({ username: 'alice', sshOptions: { ProxyCommand: 'tailcat a 22' } })
		);
		expect(new Set([a, b, c, d, e]).size).toBe(5);
	});

	it('serializes concurrent cold-start dials per key then runs concurrently once socket exists', async () => {
		let socketExists = false;
		const pool = createSshControlPool({
			isWindows: () => false,
			tmpdir: () => '/tmp',
			mkdtempSync: () => '/tmp/mssh-mutex1',
			chmodSync: vi.fn(),
			existsSync: (target) => target === '/tmp/mssh-mutex1' || socketExists,
			unlinkSync: vi.fn(),
			rmSync: vi.fn(),
			closeMaster: vi.fn().mockResolvedValue(undefined),
		});

		let activeColdCalls = 0;
		let maxConcurrentDuringColdStart = 0;
		let resolveFirst!: () => void;
		const firstStarted = new Promise<void>((r) => {
			resolveFirst = r;
		});
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r;
		});

		const config = makeConfig({ sshOptions: { ProxyCommand: 'tailcat box 22' } });
		const p1 = pool.withControlPool(config, async () => {
			activeColdCalls++;
			maxConcurrentDuringColdStart = Math.max(maxConcurrentDuringColdStart, activeColdCalls);
			resolveFirst();
			await firstGate;
			socketExists = true;
			activeColdCalls--;
			return { exitCode: 0, stdout: '1', stderr: '' };
		});

		await firstStarted;

		const p2 = pool.withControlPool(config, async () => {
			activeColdCalls++;
			maxConcurrentDuringColdStart = Math.max(maxConcurrentDuringColdStart, activeColdCalls);
			activeColdCalls--;
			return { exitCode: 0, stdout: '2', stderr: '' };
		});

		const p3 = pool.withControlPool(config, async () => {
			activeColdCalls++;
			maxConcurrentDuringColdStart = Math.max(maxConcurrentDuringColdStart, activeColdCalls);
			activeColdCalls--;
			return { exitCode: 0, stdout: '3', stderr: '' };
		});

		// While p1 is dialing, neither p2 nor p3 should have started.
		await Promise.resolve();
		expect(activeColdCalls).toBe(1);

		releaseFirst();
		const results = await Promise.all([p1, p2, p3]);
		expect(results.map((r) => r.stdout)).toEqual(['1', '2', '3']);
		expect(maxConcurrentDuringColdStart).toBe(1);
	});

	it('evicts stale control sockets and retries once on stale mux error', async () => {
		const unlinkSync = vi.fn();
		const pool = createSshControlPool({
			isWindows: () => false,
			tmpdir: () => '/tmp',
			mkdtempSync: () => '/tmp/mssh-stale1',
			chmodSync: vi.fn(),
			existsSync: () => true,
			unlinkSync,
			rmSync: vi.fn(),
			closeMaster: vi.fn().mockResolvedValue(undefined),
		});

		let attempts = 0;
		const result = await pool.withControlPool(makeConfig(), async () => {
			attempts++;
			if (attempts === 1) {
				return {
					exitCode: 255,
					stdout: '',
					stderr: 'Control socket connect(/tmp/mssh-stale1/s-abc): Connection refused',
				};
			}
			return { exitCode: 0, stdout: 'recovered', stderr: '' };
		});

		expect(attempts).toBe(2);
		expect(unlinkSync).toHaveBeenCalledTimes(1);
		expect(result).toEqual({ exitCode: 0, stdout: 'recovered', stderr: '' });
	});

	it('closes all active control masters and removes temp dir on closeAll', async () => {
		const closeMaster = vi.fn().mockResolvedValue(undefined);
		const unlinkSync = vi.fn();
		const rmSync = vi.fn();
		const pool = createSshControlPool({
			isWindows: () => false,
			tmpdir: () => '/tmp',
			mkdtempSync: () => '/tmp/mssh-close1',
			chmodSync: vi.fn(),
			existsSync: () => true,
			unlinkSync,
			rmSync,
			closeMaster,
		});

		const sock = pool.getControlPath(makeConfig());
		expect(sock).toBeDefined();
		await pool.closeAll();

		expect(closeMaster).toHaveBeenCalledWith(sock);
		expect(unlinkSync).toHaveBeenCalledWith(sock);
		expect(rmSync).toHaveBeenCalledWith('/tmp/mssh-close1', { recursive: true, force: true });
	});

	it('detects OpenSSH stale control socket errors accurately', () => {
		expect(
			isStaleControlSocketError('ControlSocket /tmp/s already exists, disabling multiplexing')
		).toBe(true);
		expect(isStaleControlSocketError('mux_client_request_session: read from master failed')).toBe(
			true
		);
		expect(isStaleControlSocketError('Permission denied (publickey).')).toBe(false);
	});

	it('wires ControlMaster options into buildSshOptionArgs and buildSshConnectionArgs only when controlPath is passed', () => {
		const defaultArgs = buildSshOptionArgs(undefined);
		expect(defaultArgs.join(' ')).not.toContain('ControlMaster');

		const muxArgs = buildSshConnectionArgs(makeConfig(), { controlPath: '/tmp/mssh/s-1234' });
		expect(muxArgs).toContain('ControlMaster=auto');
		expect(muxArgs).toContain('ControlPath=/tmp/mssh/s-1234');
		expect(muxArgs).toContain('ControlPersist=60s');
	});
});
