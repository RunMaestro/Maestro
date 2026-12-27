import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { detectProjectDevServer } from '../../../main/dev-server/project-detector';

describe('detectProjectDevServer', () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-dev-detect-'));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('respects .maestro/dev-server.json override above all else', () => {
		fs.mkdirSync(path.join(tempDir, '.maestro'));
		fs.writeFileSync(
			path.join(tempDir, '.maestro', 'dev-server.json'),
			JSON.stringify({ command: 'npm run custom:web', port: 4040, label: 'Custom Web' })
		);
		fs.writeFileSync(
			path.join(tempDir, 'package.json'),
			JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' } })
		);

		expect(detectProjectDevServer(tempDir)).toEqual({
			command: 'npm run custom:web',
			framework: 'custom',
			label: 'Custom Web',
			defaultPort: 4040,
			source: '.maestro/dev-server.json',
		});
	});

	it('detects Vite with pnpm lockfile', () => {
		fs.writeFileSync(path.join(tempDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
		fs.writeFileSync(
			path.join(tempDir, 'package.json'),
			JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '^6.0.0' } })
		);

		const result = detectProjectDevServer(tempDir);
		expect(result).toMatchObject({
			command: 'pnpm run dev',
			framework: 'vite',
			defaultPort: 5173,
			source: 'package.json#scripts.dev',
		});
	});

	it('detects Next.js with bun lockfile', () => {
		fs.writeFileSync(path.join(tempDir, 'bun.lock'), '');
		fs.writeFileSync(
			path.join(tempDir, 'package.json'),
			JSON.stringify({ scripts: { dev: 'next dev' }, dependencies: { next: '^15.0.0' } })
		);

		const result = detectProjectDevServer(tempDir);
		expect(result).toMatchObject({
			command: 'bun run dev',
			framework: 'next',
			defaultPort: 3000,
		});
	});

	it('detects FastAPI/Uvicorn Python project', () => {
		fs.writeFileSync(path.join(tempDir, 'requirements.txt'), 'fastapi==0.115.0\nuvicorn\n');
		fs.writeFileSync(
			path.join(tempDir, 'main.py'),
			'from fastapi import FastAPI\napp = FastAPI()\n'
		);

		const result = detectProjectDevServer(tempDir);
		expect(result).toMatchObject({
			command: 'uvicorn main:app --reload --host 127.0.0.1 --port 8000',
			framework: 'python-uvicorn',
			defaultPort: 8000,
		});
	});

	it('detects Go project with go.mod and main.go', () => {
		fs.writeFileSync(path.join(tempDir, 'go.mod'), 'module example.com/app\n');
		fs.writeFileSync(path.join(tempDir, 'main.go'), 'package main\nfunc main() {}\n');

		const result = detectProjectDevServer(tempDir);
		expect(result).toMatchObject({
			command: 'go run .',
			framework: 'go',
			defaultPort: 8080,
		});
	});

	it('falls back to built-in static server when index.html is present', () => {
		fs.writeFileSync(path.join(tempDir, 'index.html'), '<h1>Hello</h1>');

		const result = detectProjectDevServer(tempDir);
		expect(result).toEqual({
			command: null,
			framework: 'static',
			label: 'Static server (index.html)',
			defaultPort: null,
			source: 'index.html',
			staticRoot: tempDir,
		});
	});

	it('returns null for an empty or nonexistent directory', () => {
		expect(detectProjectDevServer(tempDir)).toBeNull();
		expect(detectProjectDevServer(path.join(tempDir, 'does-not-exist'))).toBeNull();
	});
});
