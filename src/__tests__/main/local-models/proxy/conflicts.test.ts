/** The files a proxy conflict is read from: the agent's own account and project. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { findProxyConflicts } from '../../../../main/local-models/proxy/conflicts';

const PORT = 5555;
let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-proxy-conflicts-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function write(relative: string, content: string) {
	const file = path.join(root, ...relative.split('/'));
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
	return file;
}

const agent = (id: string, toolType: string, account: string) => ({
	id,
	name: id.toUpperCase(),
	toolType,
	cwd: path.join(root, 'project'),
	gatewayUrl: `http://127.0.0.1:${PORT}/anthropic`,
	customEnvVars: {
		[toolType === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: path.join(root, account),
	},
});
const settings = (url: string) => JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } });

describe('findProxyConflicts', () => {
	it('reads each agent in its own account, and joins the agents one file affects', async () => {
		const file = await write('one/settings.json', settings('http://127.0.0.1:8080'));
		await write('two/settings.json', '{}');
		const found = await findProxyConflicts(
			[
				agent('a', 'claude-code', 'one'),
				agent('b', 'claude-code', 'two'),
				agent('c', 'claude-code', 'one'),
			],
			PORT
		);
		expect(found).toHaveLength(1);
		expect(found[0].file).toBe(file);
		expect(found[0].agents.map((entry) => entry.id)).toEqual(['a', 'c']);
	});

	it('lets the project file outrank the account file', async () => {
		await write('one/settings.json', settings('http://127.0.0.1:8080'));
		const local = await write('project/.claude/settings.local.json', settings('http://gw:1'));
		const [found] = await findProxyConflicts([agent('a', 'claude-code', 'one')], PORT);
		expect(found.file).toBe(local);
	});

	it('reads the Codex provider from config.toml', async () => {
		await write(
			'cx/config.toml',
			'model_provider = "headroom"\n[model_providers.headroom]\nbase_url = "http://127.0.0.1:8787/v1"\n'
		);
		const [found] = await findProxyConflicts([agent('a', 'codex', 'cx')], PORT);
		expect(found).toMatchObject({ setting: 'model_provider = "headroom"' });
	});

	it('finds nothing in a file that is absent or does not parse', async () => {
		await write('bad/settings.json', '{oops');
		await write('bad-cx/config.toml', '= oops');
		const agents = [
			agent('a', 'claude-code', 'bad'),
			agent('b', 'claude-code', 'missing'),
			agent('c', 'codex', 'bad-cx'),
		];
		await expect(findProxyConflicts(agents, PORT)).resolves.toEqual([]);
	});
});
