import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	listScratchpadFolderCandidates,
	normalizeRpcTreeResponse,
	parseOmpModelRoleSpec,
	readOmpSessionTreeFromJsonl,
	readOmpStackConfig,
} from '../../main/omp-workbench/ompConfigReader';

describe('ompConfigReader', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-wb-test-'));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('parses provider/modelId:effort role specs cleanly', () => {
		expect(parseOmpModelRoleSpec('default', 'openai-codex/gpt-6.2-sol:high')).toEqual({
			role: 'default',
			spec: 'openai-codex/gpt-6.2-sol:high',
			provider: 'openai-codex',
			modelId: 'gpt-6.2-sol',
			effort: 'high',
		});
		expect(parseOmpModelRoleSpec('task', 'nan/deepseek-v4-flash')).toEqual({
			role: 'task',
			spec: 'nan/deepseek-v4-flash',
			provider: 'nan',
			modelId: 'deepseek-v4-flash',
			effort: undefined,
		});
	});

	it('reads modelRoles, custom specialist agents, account routing, and per-model prompts', () => {
		fs.writeFileSync(
			path.join(tmpDir, 'config.yml'),
			[
				'steeringMode: one-at-a-time',
				'interruptMode: immediate',
				'compaction:',
				'  thresholdPercent: 90',
				'modelRoles:',
				'  default: openai-codex/gpt-6.2-sol:high',
				'  designer: anthropic/claude-opus-5-5:xhigh',
			].join('\n'),
			'utf-8'
		);
		fs.mkdirSync(path.join(tmpDir, 'agents'), { recursive: true });
		fs.writeFileSync(
			path.join(tmpDir, 'agents', 'sol.md'),
			[
				'---',
				'name: sol',
				'description: High-reasoning code reviewer',
				'model: openai-codex/gpt-6.2-sol',
				'thinking-level: xhigh',
				'tools: [read, grep, bash]',
				'---',
				'Review thoroughly.',
			].join('\n'),
			'utf-8'
		);
		fs.writeFileSync(
			path.join(tmpDir, 'account-routing.json'),
			JSON.stringify({ routes: { 'openai-codex/*': 'work-oauth' } }),
			'utf-8'
		);
		fs.mkdirSync(path.join(tmpDir, 'system-prompts'), { recursive: true });
		fs.writeFileSync(
			path.join(tmpDir, 'system-prompts', 'models.json'),
			JSON.stringify({ 'gpt-6.2-sol': 'Stay concise and verify every edit.' }),
			'utf-8'
		);

		const cfg = readOmpStackConfig(tmpDir);
		expect(cfg.steeringMode).toBe('one-at-a-time');
		expect(cfg.interruptMode).toBe('immediate');
		expect(cfg.compactionThresholdPercent).toBe(90);
		expect(cfg.modelRoles).toHaveLength(2);
		expect(cfg.modelRoles[1]).toMatchObject({
			role: 'designer',
			provider: 'anthropic',
			modelId: 'claude-opus-5-5',
			effort: 'xhigh',
		});
		expect(cfg.agents).toHaveLength(1);
		expect(cfg.agents[0]).toMatchObject({
			name: 'sol',
			description: 'High-reasoning code reviewer',
			model: 'openai-codex/gpt-6.2-sol',
			thinkingLevel: 'xhigh',
			tools: ['read', 'grep', 'bash'],
		});
		expect(cfg.accountBindings).toEqual([{ pattern: 'openai-codex/*', account: 'work-oauth' }]);
		expect(cfg.modelPrompts).toEqual([
			{ pattern: 'gpt-6.2-sol', preview: 'Stay concise and verify every edit.' },
		]);
	});

	it('normalizes live RPC get_tree responses and streams JSONL session trees', async () => {
		const rpcNormalized = normalizeRpcTreeResponse({
			leafId: 'n2',
			tree: [
				{
					entry: {
						type: 'message',
						id: 'n1',
						parentId: null,
						message: { role: 'user', content: 'Fix the build' },
					},
					children: [
						{
							entry: {
								type: 'message',
								id: 'n2',
								parentId: 'n1',
								message: {
									role: 'assistant',
									content: [{ type: 'text', text: 'Build fixed cleanly.' }],
								},
							},
							children: [],
						},
					],
				},
			],
		});
		expect(rpcNormalized.source).toBe('rpc');
		expect(rpcNormalized.leafId).toBe('n2');
		expect(rpcNormalized.roots).toHaveLength(1);
		expect(rpcNormalized.roots[0].children[0].preview).toBe('Build fixed cleanly.');

		const jsonlPath = path.join(tmpDir, 'session.jsonl');
		fs.writeFileSync(
			jsonlPath,
			[
				JSON.stringify({ type: 'session', id: 'sess-1' }),
				JSON.stringify({
					type: 'message',
					id: 'a1',
					parentId: null,
					message: { role: 'user', content: 'Hello OMP' },
				}),
				JSON.stringify({
					type: 'message',
					id: 'tr1',
					parentId: 'a1',
					message: { role: 'toolResult', content: 'huge output' },
				}),
				JSON.stringify({
					type: 'compaction',
					id: 'c1',
					parentId: 'a1',
					summary: 'Compacted earlier turns',
				}),
			].join('\n'),
			'utf-8'
		);

		const fromDisk = await readOmpSessionTreeFromJsonl(jsonlPath);
		expect(fromDisk.source).toBe('jsonl');
		expect(fromDisk.leafId).toBe('c1');
		expect(fromDisk.roots).toHaveLength(1);
		expect(fromDisk.roots[0].id).toBe('a1');
		expect(fromDisk.roots[0].children).toHaveLength(1);
		expect(fromDisk.roots[0].children[0].label).toBe('Compaction checkpoint');
	});

	it('deduplicates scratchpad folder candidates and preserves current/recent ordering', () => {
		const sub = path.join(tmpDir, 'my-repo');
		fs.mkdirSync(path.join(sub, '.git'), { recursive: true });
		const candidates = listScratchpadFolderCandidates({
			currentCwd: sub,
			recentPaths: [sub, tmpDir],
		});
		expect(candidates[0].path).toBe(path.resolve(sub));
		expect(candidates[0].category).toBe('current');
		expect(candidates[0].isGitRepo).toBe(true);
		const tmpMatches = candidates.filter(
			(c) => c.path.toLowerCase() === path.resolve(sub).toLowerCase()
		);
		expect(tmpMatches).toHaveLength(1);
	});
});
