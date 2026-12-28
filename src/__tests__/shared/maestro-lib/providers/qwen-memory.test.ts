/**
 * Tests for qwen-memory.ts - which folder Qwen Code keeps a project's memory in.
 */

import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import * as path from 'path';
import {
	qwenLegacyProjectKey,
	qwenProjectKey,
	resolveQwenMemoryBaseDir,
	resolveQwenProjectMemoryDir,
	type QwenMemoryInput,
} from '../../../../shared/maestro-lib/providers/qwen-memory';

const home = path.resolve('/home/me');
const project = path.resolve('/Work/My Repo/app');

/** Qwen's key, spelled out from its algorithm rather than through the module. */
function expectedKey(root: string, lowercase: boolean): string {
	const folded = lowercase ? path.resolve(root).toLowerCase() : path.resolve(root);
	const digest = createHash('sha256').update(folded).digest('hex').slice(0, 16);
	return `${folded.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 120)}-${digest}`;
}

function input(overrides: Partial<QwenMemoryInput> = {}): QwenMemoryInput {
	return {
		projectRoot: project,
		homeDir: home,
		platform: 'darwin',
		exists: () => false,
		...overrides,
	};
}

describe('qwenProjectKey', () => {
	it('encodes the path and appends a 16-character hash of it', () => {
		expect(qwenProjectKey(project, 'darwin')).toBe(expectedKey(project, false));
	});

	it('lowercases the path on Windows before encoding and hashing it', () => {
		expect(qwenProjectKey(project, 'win32')).toBe(expectedKey(project, true));
		expect(qwenProjectKey(project, 'win32')).not.toBe(qwenProjectKey(project, 'linux'));
	});

	it('keeps only the first 120 encoded characters before the hash', () => {
		const deep = path.join(project, 'a'.repeat(200));
		const key = qwenProjectKey(deep, 'linux');
		expect(key).toHaveLength(120 + 1 + 16);
		expect(key).toBe(expectedKey(deep, false));
	});

	it('has a legacy form without the hash', () => {
		expect(qwenLegacyProjectKey(project, 'win32')).toBe(
			path
				.resolve(project)
				.toLowerCase()
				.replace(/[^a-zA-Z0-9]/g, '-')
		);
	});
});

describe('resolveQwenMemoryBaseDir', () => {
	it('defaults to ~/.qwen', () => {
		expect(resolveQwenMemoryBaseDir(input())).toBe(path.join(home, '.qwen'));
	});

	it('prefers QWEN_CODE_MEMORY_BASE_DIR, then QWEN_RUNTIME_DIR, then QWEN_HOME', () => {
		const all = {
			memoryBaseDir: path.resolve('/mem'),
			runtimeDir: path.resolve('/runtime'),
			qwenHome: path.resolve('/qhome'),
		};
		expect(resolveQwenMemoryBaseDir(input(all))).toBe(path.resolve('/mem'));
		expect(resolveQwenMemoryBaseDir(input({ ...all, memoryBaseDir: undefined }))).toBe(
			path.resolve('/runtime')
		);
		expect(resolveQwenMemoryBaseDir(input({ qwenHome: path.resolve('/qhome') }))).toBe(
			path.resolve('/qhome')
		);
	});

	it('expands ~ and resolves a relative value against the project', () => {
		expect(resolveQwenMemoryBaseDir(input({ memoryBaseDir: '~/qmem' }))).toBe(
			path.join(home, 'qmem')
		);
		expect(resolveQwenMemoryBaseDir(input({ memoryBaseDir: 'local-mem' }))).toBe(
			path.join(project, 'local-mem')
		);
	});
});

describe('resolveQwenProjectMemoryDir', () => {
	const base = path.join(home, '.qwen');
	const current = path.join(base, 'projects', expectedKey(project, false), 'memory');

	it('uses the current key when no store exists yet', () => {
		expect(resolveQwenProjectMemoryDir(input())).toBe(current);
	});

	it('keeps the store inside the project when QWEN_CODE_MEMORY_LOCAL=1', () => {
		expect(resolveQwenProjectMemoryDir(input({ memoryLocal: '1' }))).toBe(
			path.join(project, '.qwen', 'memory')
		);
		expect(resolveQwenProjectMemoryDir(input({ memoryLocal: 'true' }))).toBe(current);
	});

	it('opens a store an older release wrote under the bare folder key', () => {
		const legacy = path.join(base, 'projects', qwenLegacyProjectKey(project, 'darwin'), 'memory');
		const existing = new Set([legacy]);
		expect(resolveQwenProjectMemoryDir(input({ exists: (p) => existing.has(p) }))).toBe(legacy);
	});

	it("opens a store an older release keyed by the git repository's root", () => {
		const repo = path.dirname(project);
		const legacy = path.join(base, 'projects', qwenLegacyProjectKey(repo, 'darwin'), 'memory');
		const existing = new Set([path.join(repo, '.git'), legacy]);
		expect(resolveQwenProjectMemoryDir(input({ exists: (p) => existing.has(p) }))).toBe(legacy);
	});

	it('prefers the current store when both exist', () => {
		const legacy = path.join(base, 'projects', qwenLegacyProjectKey(project, 'darwin'), 'memory');
		const existing = new Set([current, legacy]);
		expect(resolveQwenProjectMemoryDir(input({ exists: (p) => existing.has(p) }))).toBe(current);
	});
});
