import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const {
	mockRestoreCueBackupAll,
	mockRestoreCueBackupFile,
	mockResolveCueBackupIdentifier,
	mockInspectCueBackup,
	mockEvaluateConfig,
} = vi.hoisted(() => ({
	mockRestoreCueBackupAll: vi.fn(),
	mockRestoreCueBackupFile: vi.fn(),
	mockResolveCueBackupIdentifier: vi.fn(() => '/tmp/backup.zip'),
	mockInspectCueBackup: vi.fn(() => ({ workspaces: [] })),
	mockEvaluateConfig: vi.fn(async () => ({
		ok: true,
		outcome: 'allow',
		chokePoint: 'config-load',
		preset: 'balanced',
		managedPolicyRevision: null,
		violations: [],
		appliedWaivers: [],
		evaluatedAt: 1_700_000_000_000,
	})),
}));

vi.mock('electron', () => ({
	app: {
		getPath: () => '/tmp/maestro-userdata',
		getVersion: () => '1.0.0-test',
	},
}));

vi.mock('../../../../main/cue/backup/cue-backup-manager', () => ({
	createCueBackup: vi.fn(),
	deleteCueBackup: vi.fn(),
	getCueBackupDiffStatus: vi.fn(),
	inspectCueBackup: mockInspectCueBackup,
	listCueBackups: vi.fn(() => []),
	resolveCueBackupIdentifier: mockResolveCueBackupIdentifier,
	restoreCueBackupAll: mockRestoreCueBackupAll,
	restoreCueBackupFile: mockRestoreCueBackupFile,
}));

vi.mock('../../../../main/cue/policy/cue-policy-runtime', () => ({
	createSettingsStorePresetAdapter: vi.fn(() => ({
		getPreset: () => 'balanced',
		setPreset: () => {},
	})),
	ensureDesktopCuePolicyService: vi.fn(async () => ({
		evaluateConfig: mockEvaluateConfig,
	})),
}));

import { registerCueCallbacks } from '../../../../main/web-server/callbacks/cueCallbacks';
import type { WebServer } from '../../../../main/web-server/WebServer';
import type { CueParityActionCallback } from '../../../../main/web-server/types';
import { canCreateFileSymlink } from '../../../helpers/symlink';

describe('registerCueCallbacks security & parity regressions', () => {
	let tmpDir: string;
	let projectA: string;
	let projectB: string;
	let outsideDir: string;
	let parityHandler: CueParityActionCallback;

	beforeEach(() => {
		vi.clearAllMocks();
		tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-callbacks-test-')));
		projectA = path.join(tmpDir, 'project-a');
		projectB = path.join(tmpDir, 'project-b');
		outsideDir = path.join(tmpDir, 'outside');

		fs.mkdirSync(path.join(projectA, '.maestro'), { recursive: true });
		fs.mkdirSync(path.join(projectB, '.maestro'), { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });

		fs.writeFileSync(
			path.join(projectA, '.maestro', 'cue.yaml'),
			'settings:\n  max_concurrent: 2\nsubscriptions: []\n',
			'utf-8'
		);
		fs.writeFileSync(
			path.join(projectB, '.maestro', 'cue.yaml'),
			'settings:\n  max_concurrent: 4\nsubscriptions: []\n',
			'utf-8'
		);
		fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SECRET_HOST_CONTENT\n', 'utf-8');

		const serverStub = {
			// The gate and injection-screen setters stay stubbed in case the source
			// still registers them one by one beside registerCallbacks().
			setSetCueSubscriptionGateCallback: vi.fn(),
			setSetCueSubscriptionInjectionScreenCallback: vi.fn(),
			registerCallbacks: vi.fn((partial: { cueParityAction?: CueParityActionCallback }) => {
				if (partial.cueParityAction) parityHandler = partial.cueParityAction;
			}),
		} as unknown as WebServer;

		registerCueCallbacks(serverStub, {
			getCueEngine: () => null,
			settingsStore: {
				get: vi.fn((_key: string, fallback?: unknown) => fallback ?? []),
				set: vi.fn(),
			} as never,
			sessionsStore: {
				get: vi.fn(() => [
					{
						id: 'agent-b',
						name: 'Agent B',
						cwd: projectB,
						projectRoot: projectB,
					},
				]),
			} as never,
		});
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('rejects blank or non-string relativePath in cue_backup_restore instead of restoring all workspaces', async () => {
		await expect(
			parityHandler('cue_backup_restore', { id: 'b1', relativePath: '   ' }, { cli: true })
		).rejects.toThrow(/relativePath must be a non-empty string/);
		expect(mockRestoreCueBackupAll).not.toHaveBeenCalled();

		await expect(
			parityHandler('cue_backup_restore', { id: 'b1', relativePath: 123 }, { cli: true })
		).rejects.toThrow(/relativePath must be a non-empty string/);
		expect(mockRestoreCueBackupAll).not.toHaveBeenCalled();

		// Omitting relativePath still restores all as intended.
		mockRestoreCueBackupAll.mockReturnValueOnce({ written: 2, skipped: [] });
		const res = (await parityHandler('cue_backup_restore', { id: 'b1' }, { cli: true })) as {
			mode: string;
		};
		expect(res.mode).toBe('all');
		expect(mockRestoreCueBackupAll).toHaveBeenCalledTimes(1);
	});

	it('gives explicit projectRoot priority over agentId in cue_config_validate (matching cue_config_show)', async () => {
		const showResult = (await parityHandler(
			'cue_config_show',
			{ projectRoot: projectA, agentId: 'agent-b' },
			{ cli: true }
		)) as { projectRoot: string; configPath: string };
		const validateResult = (await parityHandler(
			'cue_config_validate',
			{ projectRoot: projectA, agentId: 'agent-b' },
			{ cli: true }
		)) as { valid: boolean; projectRoot: string; configPath: string };

		expect(validateResult.projectRoot).toBe(projectA);
		expect(validateResult.projectRoot).toBe(showResult.projectRoot);
		expect(validateResult.configPath).toBe(path.join(projectA, '.maestro', 'cue.yaml'));
		expect(mockEvaluateConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				projectRoot: projectA,
				sessionId: 'agent-b',
			})
		);

		// Even with an unknown agentId, explicit projectRoot still wins without throwing.
		const withUnknownAgent = (await parityHandler(
			'cue_config_validate',
			{ projectRoot: projectA, agentId: 'does-not-exist' },
			{ cli: true }
		)) as { projectRoot: string };
		expect(withUnknownAgent.projectRoot).toBe(projectA);
	});

	it('blocks browser/session WS clients from reading arbitrary host files via cue_config_validate filePath', async () => {
		const secretFile = path.join(outsideDir, 'secret.txt');

		// Browser client attempting arbitrary host file read MUST be rejected before reading.
		await expect(
			parityHandler('cue_config_validate', { filePath: secretFile }, { cli: false })
		).rejects.toThrow(/Access denied/i);
		expect(mockEvaluateConfig).not.toHaveBeenCalled();

		// Valid file inside allowed projectB root succeeds for browser clients.
		const allowedPath = path.join(projectB, '.maestro', 'cue.yaml');
		const browserOk = (await parityHandler(
			'cue_config_validate',
			{ filePath: allowedPath },
			{ cli: false }
		)) as { valid: boolean; projectRoot: string };
		expect(browserOk.valid).toBe(true);
		expect(browserOk.projectRoot).toBe(projectB);

		// Local maestro-cli preserves arbitrary local filePath validation.
		const localYaml = path.join(outsideDir, 'standalone.yaml');
		fs.writeFileSync(localYaml, 'settings:\n  max_concurrent: 1\nsubscriptions: []\n', 'utf-8');
		const cliOk = (await parityHandler(
			'cue_config_validate',
			{ filePath: localYaml },
			{ cli: true }
		)) as { valid: boolean };
		expect(cliOk.valid).toBe(true);
	});

	it.skipIf(!canCreateFileSymlink)(
		'blocks browser clients from validating a symlink inside an allowed project that points outside',
		async () => {
			const escapeLink = path.join(projectB, '.maestro', 'escape.yaml');
			fs.symlinkSync(path.join(outsideDir, 'secret.txt'), escapeLink);
			await expect(
				parityHandler('cue_config_validate', { filePath: escapeLink }, { cli: false })
			).rejects.toThrow(/Access denied/i);
		}
	);
});
