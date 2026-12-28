import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	buildRewardBridgeChildEnv,
	dispatchAwardToCrewReinforcement,
	REWARD_BRIDGE_TIMEOUT_MS,
	resolveRewardBridgeNodeExecutable,
	resolveRewardSignalPolicy,
} from '../../../main/crew/reward-reinforcement-bridge';
import { canCreateFileSymlink } from '../../helpers/symlink';

describe('Crew Reward -> Native Reinforcement Bridge', () => {
	let tempDir: string;
	let outsideDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-reward-bridge-'));
		outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-reward-outside-'));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
		fs.rmSync(outsideDir, { recursive: true, force: true });
	});

	it('maps Manager Stamps deterministically onto Crew memory buckets and signed GRPO deltas', () => {
		expect(resolveRewardSignalPolicy('MVP')).toEqual({
			grpoDelta: 1.0,
			bucket: 'preferences',
			confidence: 0.95,
			pinned: true,
		});
		expect(resolveRewardSignalPolicy('Promoted')).toEqual({
			grpoDelta: 0.85,
			bucket: 'preferences',
			confidence: 0.9,
			pinned: false,
		});
		expect(resolveRewardSignalPolicy('Needs Coffee')).toEqual({
			grpoDelta: -0.4,
			bucket: 'dead-ends',
			confidence: 0.85,
			pinned: false,
		});
		expect(resolveRewardSignalPolicy('On Watch')).toEqual({
			grpoDelta: -0.6,
			bucket: 'dead-ends',
			confidence: 0.9,
			pinned: false,
		});
		expect(resolveRewardSignalPolicy(null)).toEqual({
			grpoDelta: 0.5,
			bucket: 'insights',
			confidence: 0.85,
			pinned: false,
		});
	});

	it('returns not_installed cleanly when reposDir is absent or persona has no memory module', async () => {
		const receipt = await dispatchAwardToCrewReinforcement({
			personaId: 'pacemaker',
			stamp: 'MVP',
			note: 'Great cadence check',
			taskId: 'task-1',
			taskTitle: 'Sprint delivery',
			reposDir: path.join(tempDir, 'missing-repos'),
		});
		expect(receipt.status).toBe('not_installed');
		expect(receipt.engine).toBe('none');
		expect(receipt.grpoDelta).toBeNull();
	});

	it.skipIf(!canCreateFileSymlink)(
		'refuses symlinked memory.js modules escaping reposDir',
		async () => {
			const reposDir = path.join(tempDir, 'repos');
			const hooksDir = path.join(reposDir, 'NeckBeard', 'hooks');
			fs.mkdirSync(hooksDir, { recursive: true });
			const evilJs = path.join(outsideDir, 'evil.js');
			fs.writeFileSync(
				evilJs,
				'module.exports = { recordGrpoSignal() {}, addMemory() {} };',
				'utf8'
			);
			fs.symlinkSync(evilJs, path.join(hooksDir, 'memory.js'));

			const receiptLeaf = await dispatchAwardToCrewReinforcement({
				personaId: 'neckbeard',
				stamp: 'MVP',
				note: 'Clean boundary proof',
				reposDir,
			});
			expect(receiptLeaf.status).toBe('not_installed');
		}
	);

	it('refuses symlinked parent directories escaping reposDir', async () => {
		const reposDir = path.join(tempDir, 'repos');
		const hooksDir = path.join(reposDir, 'NeckBeard', 'hooks');
		fs.mkdirSync(path.dirname(hooksDir), { recursive: true });

		// Symlinked `hooks/` parent directory rejected
		const outsideHooks = path.join(outsideDir, 'hooks');
		fs.mkdirSync(outsideHooks, { recursive: true });
		fs.writeFileSync(
			path.join(outsideHooks, 'memory.js'),
			'module.exports = { recordGrpoSignal() {}, addMemory() {} };',
			'utf8'
		);
		fs.symlinkSync(outsideHooks, hooksDir, 'junction');
		const receiptParent = await dispatchAwardToCrewReinforcement({
			personaId: 'neckbeard',
			stamp: 'MVP',
			note: 'Parent symlink check',
			reposDir,
		});
		expect(receiptParent.status).toBe('not_installed');

		// Symlinked reposDir ancestor rejected
		const symReposRoot = path.join(tempDir, 'sym-repos-root');
		const realOutsideRepos = path.join(outsideDir, 'real-repos');
		fs.mkdirSync(path.join(realOutsideRepos, 'NeckBeard', 'hooks'), { recursive: true });
		fs.writeFileSync(
			path.join(realOutsideRepos, 'NeckBeard', 'hooks', 'memory.js'),
			'module.exports = { recordGrpoSignal() {}, addMemory() {} };',
			'utf8'
		);
		fs.symlinkSync(realOutsideRepos, symReposRoot, 'junction');
		const receiptRoot = await dispatchAwardToCrewReinforcement({
			personaId: 'neckbeard',
			stamp: 'MVP',
			note: 'Root symlink check',
			reposDir: symReposRoot,
			homeDir: tempDir,
		});
		expect(receiptRoot.status).toBe('not_installed');
	});

	it('dispatches task-linked awards asynchronously to an installed hooks/memory.js engine with DLP scrubbing and CREW_CONFIG_DIR isolation', async () => {
		const reposDir = path.join(tempDir, 'repos');
		const configDir = path.join(tempDir, 'crew-config');
		const hooksDir = path.join(reposDir, 'NeckBeard', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });
		fs.mkdirSync(configDir, { recursive: true });

		// Minimal CJS stub matching Crew's real hooks/memory.js contract (writes to process.env.CREW_CONFIG_DIR)
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`'use strict';
const fs = require('fs');
const path = require('path');
module.exports = {
  recordGrpoSignal(signal, _opts, env) {
    const out = path.join(env.CREW_CONFIG_DIR, 'grpo.jsonl');
    fs.appendFileSync(out, JSON.stringify(signal) + '\\n', 'utf8');
    return { id: 'grpo-test-1' };
  },
  addMemory(bucket, input, _opts, env) {
    const out = path.join(env.CREW_CONFIG_DIR, bucket + '.jsonl');
    fs.appendFileSync(out, JSON.stringify(input) + '\\n', 'utf8');
    return { id: 'mem-test-1' };
  },
};`,
			'utf8'
		);

		const receipt = await dispatchAwardToCrewReinforcement({
			personaId: 'neckbeard',
			stamp: 'MVP',
			note: 'Nailed constant-time PKCE verifier; zero leaks sk-1234567890abcdef1234567890abcdef',
			taskId: 'ws:public-release-audit',
			taskTitle: 'Public Release Audit',
			flashmobSlug: 'public-release-audit',
			workSummary: 'Hardened auth boundary and test suite',
			reposDir,
			configDirOverride: configDir,
		});

		expect(receipt.status).toBe('recorded');
		expect(receipt.engine).toBe('hooks/memory.js');
		expect(receipt.bucket).toBe('preferences');
		expect(receipt.grpoDelta).toBe(1.0);
		expect(receipt.detail).toContain('GRPO +1.00');

		const grpoRows = fs
			.readFileSync(path.join(configDir, 'grpo.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(grpoRows).toHaveLength(1);
		expect(grpoRows[0].delta).toBe(1.0);
		expect(String(grpoRows[0].summary)).toContain('Task "Public Release Audit"');
		expect(String(grpoRows[0].summary)).not.toContain('sk-1234567890abcdef');

		const prefRows = fs
			.readFileSync(path.join(configDir, 'preferences.jsonl'), 'utf8')
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(prefRows).toHaveLength(1);
		expect(prefRows[0].trustTier).toBe('verified-human');
		expect(prefRows[0].pinned).toBe(true);
		expect(prefRows[0].tags).toContain('task:public-release-audit');
	});

	it('builds a strictly allowlisted child env (no API keys/tokens/loaders), redacts stderr secrets, and enforces async timeout', async () => {
		// 1. Strict allowlist env
		const posixEnv = buildRewardBridgeChildEnv(
			'/Users/alice/.config/crew',
			{
				PATH: '/usr/local/bin:/usr/bin',
				HOME: '/Users/alice',
				TMPDIR: '/tmp',
				ANTHROPIC_API_KEY: 'sk-ant-secret',
				GITHUB_TOKEN: ['ghp', 'secret123456789012345678901234567890'].join('_'),
				OPENAI_API_KEY: 'sk-openai-secret',
				NODE_OPTIONS: '--require /tmp/pwn.js',
				NODE_PATH: '/tmp/evil',
				ELECTRON_RUN_AS_NODE: '1',
				LD_PRELOAD: '/tmp/evil.so',
			},
			'darwin'
		);
		expect(posixEnv.CREW_CONFIG_DIR).toBe('/Users/alice/.config/crew');
		expect(posixEnv.PATH).toBe('/usr/local/bin:/usr/bin');
		expect(posixEnv.HOME).toBe('/Users/alice');
		expect(posixEnv.TMPDIR).toBe('/tmp');
		expect(posixEnv.ANTHROPIC_API_KEY).toBeUndefined();
		expect(posixEnv.GITHUB_TOKEN).toBeUndefined();
		expect(posixEnv.OPENAI_API_KEY).toBeUndefined();
		expect(posixEnv.NODE_OPTIONS).toBeUndefined();
		expect(posixEnv.NODE_PATH).toBeUndefined();
		expect(posixEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(posixEnv.LD_PRELOAD).toBeUndefined();

		// 2. Redacts secrets in stderr when memory.js fails
		const reposDir = path.join(tempDir, 'repos');
		const hooksDir = path.join(reposDir, 'EdgeLord', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`module.exports = {
  recordGrpoSignal() {
    process.stderr.write('boom token ' + 'ghp_' + 'abcdefghijklmnopqrstuvwxyz123456 Authorization: Bearer secret-bearer-999999');
    process.exit(1);
  },
  addMemory() {},
};`,
			'utf8'
		);

		const errReceipt = await dispatchAwardToCrewReinforcement({
			personaId: 'edgelord',
			stamp: 'MVP',
			note: 'Trigger error redaction check',
			reposDir,
			configDirOverride: path.join(tempDir, 'cfg'),
		});
		expect(errReceipt.status).toBe('error');
		expect(errReceipt.detail).not.toContain(['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_'));
		expect(errReceipt.detail).not.toContain('secret-bearer-999999');
		expect(errReceipt.detail).toContain('[REDACTED_');

		// 3. Enforces async timeout cleanly without blocking event loop
		const slowHooksDir = path.join(reposDir, 'Hipster', 'hooks');
		fs.mkdirSync(slowHooksDir, { recursive: true });
		fs.writeFileSync(
			path.join(slowHooksDir, 'memory.js'),
			`module.exports = {
  recordGrpoSignal() {
    const end = Date.now() + 5000;
    while (Date.now() < end) {}
    return { id: 'late' };
  },
  addMemory() {},
};`,
			'utf8'
		);

		let timerTickedWhileRunning = false;
		const tickTimer = setTimeout(() => {
			timerTickedWhileRunning = true;
		}, 20);
		const timeoutReceipt = await dispatchAwardToCrewReinforcement({
			personaId: 'hipster',
			stamp: 'MVP',
			note: 'Timeout check',
			reposDir,
			configDirOverride: path.join(tempDir, 'cfg'),
			timeoutMs: 150,
		});
		clearTimeout(tickTimer);
		expect(timerTickedWhileRunning).toBe(true);
		expect(timeoutReceipt.status).toBe('error');
		expect(timeoutReceipt.detail).toMatch(/unresolved/i);
		expect(timeoutReceipt.detail).toMatch(/timed out/i);
		expect(timeoutReceipt.detail).not.toMatch(/declined/i);
	});

	it('waits for child termination with SIGKILL escalation on timeout and reports unresolved instead of recorded or declined (POSIX)', async () => {
		if (process.platform === 'win32') return;
		const reposDir = path.join(tempDir, 'repos');
		const cfgDir = path.join(tempDir, 'cfg-term');
		fs.mkdirSync(cfgDir, { recursive: true });
		const pidFile = path.join(cfgDir, 'child.pid');
		const lateMarkerFile = path.join(cfgDir, 'late-mutation.txt');

		// Case 1: Child traps SIGTERM and ignores it while trying to mutate disk later
		const hooksDir = path.join(reposDir, 'NeckBeard', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`'use strict';
const fs = require('fs');
const path = require('path');
process.on('SIGTERM', () => {});
module.exports = {
  recordGrpoSignal(_sig, _opts, env) {
    fs.writeFileSync(path.join(env.CREW_CONFIG_DIR, 'child.pid'), String(process.pid), 'utf8');
    setTimeout(() => {
      fs.writeFileSync(path.join(env.CREW_CONFIG_DIR, 'late-mutation.txt'), 'mutated', 'utf8');
      process.exit(0);
    }, 5000);
    // Keep process alive past timeout until SIGKILL
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  },
  addMemory() {},
};`,
			'utf8'
		);

		const t0 = Date.now();
		const receipt = await dispatchAwardToCrewReinforcement({
			personaId: 'neckbeard',
			stamp: 'MVP',
			note: 'Stubborn child termination test',
			reposDir,
			configDirOverride: cfgDir,
			timeoutMs: 120,
		});
		const elapsed = Date.now() - t0;

		expect(receipt.status).toBe('error');
		expect(receipt.detail).toMatch(/unresolved/i);
		expect(receipt.detail).not.toMatch(/declined/i);
		expect(elapsed).toBeLessThan(3_000);
		expect(fs.existsSync(lateMarkerFile)).toBe(false);

		// Confirm child PID is actually terminated before dispatch resolved
		if (fs.existsSync(pidFile)) {
			const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
			expect(Number.isInteger(pid) && pid > 0).toBe(true);
			expect(() => process.kill(pid, 0)).toThrow();
		}

		// Case 2: Child traps SIGTERM and exits 0 after deadline must NEVER report recorded
		const rainHooksDir = path.join(reposDir, 'RainMaker', 'hooks');
		fs.mkdirSync(rainHooksDir, { recursive: true });
		fs.writeFileSync(
			path.join(rainHooksDir, 'memory.js'),
			`'use strict';
process.on('SIGTERM', () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ ok: true, engine: 'hooks/memory.js', bucket: 'preferences', grpoDelta: 1 }));
    process.exit(0);
  }, 40);
});
module.exports = {
  recordGrpoSignal() {
    const start = Date.now();
    // Wait asynchronously via nested event-loop block is not needed; spin briefly would block SIGTERM,
    // so keep running with active timer via sync wrapper? Instead use top-level timer wait before exit.
    return { id: 'pending' };
  },
  addMemory() {
    // Keep child alive via unref=false timer after module exports return
    setTimeout(() => {}, 5000);
  },
};`,
			'utf8'
		);
		const lateExitReceipt = await dispatchAwardToCrewReinforcement({
			personaId: 'rainmaker',
			stamp: 'MVP',
			note: 'Late exit 0 test',
			reposDir,
			configDirOverride: cfgDir,
			timeoutMs: 120,
		});
		expect(lateExitReceipt.status).toBe('error');
		expect(lateExitReceipt.detail).toMatch(/unresolved/i);
		expect(lateExitReceipt.detail).not.toMatch(/declined/i);
	});

	it('compiles the exact verified FD bytes via Module._compile and preserves relative require() resolution', async () => {
		const reposDir = path.join(tempDir, 'repos');
		const cfgDir = path.join(tempDir, 'cfg-rel');
		fs.mkdirSync(cfgDir, { recursive: true });
		const hooksDir = path.join(reposDir, 'Hipster', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });

		fs.writeFileSync(
			path.join(hooksDir, 'helper.js'),
			`'use strict';
module.exports = {
  tagSummary(s) { return 'rel-helper:' + s; },
};`,
			'utf8'
		);
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`\uFEFF'use strict';
const helper = require('./helper');
module.exports = {
  recordGrpoSignal(sig) { return { id: 'grpo-rel-1', summary: helper.tagSummary(sig.summary) }; },
  addMemory(bucket, entry) { return { id: 'mem-rel-1', bucket, summary: helper.tagSummary(entry.summary) }; },
};`,
			'utf8'
		);

		const receipt = await dispatchAwardToCrewReinforcement({
			personaId: 'hipster',
			stamp: 'MVP',
			note: 'Relative helper check',
			reposDir,
			configDirOverride: cfgDir,
		});
		expect(receipt.status).toBe('recorded');
		expect(receipt.engine).toBe('hooks/memory.js');
		expect(receipt.bucket).toBe('preferences');
		expect(receipt.grpoDelta).toBe(1);
	});

	it('runs DLP redaction with line boundaries intact BEFORE flattening/clipping inputs and stderr (CodeRabbit I6)', async () => {
		const reposDir = path.join(tempDir, 'repos-dlp');
		const cfgDir = path.join(tempDir, 'cfg-dlp');
		fs.mkdirSync(cfgDir, { recursive: true });
		const hooksDir = path.join(reposDir, 'NeckBeard', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`'use strict';
module.exports = {
  recordGrpoSignal() { return { id: 'g1' }; },
  addMemory() { return { id: 'm1' }; },
};`,
			'utf8'
		);

		const pemBlock = [
			'-----BEGIN RSA PRIVATE KEY-----',
			'MIIEowIBAAKCAQEA' + 'A'.repeat(260),
			'SECRET_KEY_BODY_LINE_PAST_240_CHARS',
			'-----END RSA PRIVATE KEY-----',
		].join('\n');

		let capturedSummary = '';
		const receipt = await dispatchAwardToCrewReinforcement({
			personaId: 'neckbeard',
			stamp: 'MVP',
			note: `Great catch on key handling:\n${pemBlock}`,
			reposDir,
			configDirOverride: cfgDir,
			runNodeScript: async ({ stdinJson }) => {
				const parsed = JSON.parse(stdinJson) as { summary: string };
				capturedSummary = parsed.summary;
				return {
					exitCode: 1,
					stdout: '',
					stderr: `Engine error with leaked key:\n${pemBlock}`,
				};
			},
		});

		expect(capturedSummary).not.toContain('MIIEowIBAAKCAQEA');
		expect(capturedSummary).not.toContain('SECRET_KEY_BODY_LINE');
		expect(receipt.status).toBe('error');
		expect(receipt.detail).not.toContain('MIIEowIBAAKCAQEA');
		expect(receipt.detail).not.toContain('SECRET_KEY_BODY_LINE');
	});

	it('reuses process.execPath under Node hosts and falls back to bare node under Electron or non-node binaries', () => {
		expect(
			resolveRewardBridgeNodeExecutable(
				'C:\\hostedtoolcache\\windows\\node\\22.12.0\\x64\\node.exe',
				{}
			)
		).toBe('C:\\hostedtoolcache\\windows\\node\\22.12.0\\x64\\node.exe');
		expect(resolveRewardBridgeNodeExecutable('/opt/homebrew/bin/node', {})).toBe(
			'/opt/homebrew/bin/node'
		);
		expect(
			resolveRewardBridgeNodeExecutable('C:\\Program Files\\Maestro\\Maestro.exe', {
				electron: '34.0.0',
			})
		).toBe('node');
		expect(resolveRewardBridgeNodeExecutable('/usr/local/bin/node', { electron: '34.0.0' })).toBe(
			'node'
		);
		expect(
			resolveRewardBridgeNodeExecutable('/Applications/Maestro.app/Contents/MacOS/Maestro', {})
		).toBe('node');
		expect(resolveRewardBridgeNodeExecutable('./node', {})).toBe('node');
		expect(resolveRewardBridgeNodeExecutable('\\\\server\\share\\node.exe', {})).toBe('node');
		expect(REWARD_BRIDGE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
	});
});
