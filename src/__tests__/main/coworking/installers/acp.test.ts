import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	getInstallStatus,
	installFor,
	installedServerSpec,
	uninstallFor,
} from '../../../../main/coworking/coworking-installer';

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => h.dir }));
vi.mock('../../../../main/coworking/coworking-bridge', () => ({
	getBridgeEnvVar: () => ({ name: 'SOCKET', value: '/tmp/new.sock' }),
}));
vi.mock('../../../../main/coworking/coworking-server-paths', () => ({
	ensureCoworkingServerScript: async () => '/server.js',
	buildMcpServerSpec: async (env: Record<string, string>) => ({
		command: '/bin/node',
		args: ['/server.js'],
		env,
	}),
}));

beforeEach(() => {
	h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-coworking-acp-'));
});
afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

it('stores the choice of the user, and builds the server of each session fresh', async () => {
	await expect(installedServerSpec('acp')).resolves.toBeUndefined();
	await installFor('acp');
	expect(fs.readFileSync(path.join(h.dir, 'acp-mcp-servers.json'), 'utf8')).not.toContain('.sock');
	await expect(installedServerSpec('acp')).resolves.toMatchObject({
		env: { SOCKET: '/tmp/new.sock' },
	});
	await uninstallFor('acp');
	await expect(installedServerSpec('acp')).resolves.toBeUndefined();
});

it('lists ACP only while ACP Agents is on', async () => {
	const listed = async (acpAgents: boolean) =>
		(await getInstallStatus({ acpAgents })).some(({ agentId }) => agentId === 'acp');
	await expect(listed(false)).resolves.toBe(false);
	await expect(listed(true)).resolves.toBe(true);
});
