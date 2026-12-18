/**
 * Consolidated Static Architecture Guardrails for Crew.
 *
 * Replaces dozens of per-file `fs.readFileSync` source-grep tests with a single
 * fast `node` suite covering:
 * 1. Backend & shared Electron-free invariant (`src/main/crew/**`, `src/shared/crew/**`)
 * 2. Shared purity (no Node/React/SQLite/main/renderer imports in `src/shared/crew/**`)
 * 3. Memory-only Federation mirror (`federation-crew-mirror.ts` never imports `better-sqlite3`)
 * 4. Crew Desktop ledger isolation (`crew-ledger-reader.ts` removed; no `src/main/crew/**` file opens `ledger.db`)
 * 5. Zero em/en dashes (`U+2013` / `U+2014`) across all Crew backend, shared, and renderer sources
 * 6. Renderer zero hardcoded hex colors (`#[0-9a-fA-F]{3,8}`) and zero bare `outline-none`
 *    without a focus ring across `src/renderer/components/Crew/**` and `CrewSettingsSection.tsx`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function collectFiles(dir: string, exts: RegExp): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectFiles(full, exts));
		else if (entry.isFile() && exts.test(entry.name)) out.push(full);
	}
	return out.sort();
}

function stripComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

describe('Crew static architecture guardrails', () => {
	const mainFiles = collectFiles(path.join(REPO_ROOT, 'src/main/crew'), /\.ts$/);
	const sharedFiles = collectFiles(path.join(REPO_ROOT, 'src/shared/crew'), /\.ts$/);
	const rendererFiles = [
		...collectFiles(path.join(REPO_ROOT, 'src/renderer/components/Crew'), /\.tsx?$/),
		path.join(REPO_ROOT, 'src/renderer/components/Settings/CrewSettingsSection.tsx'),
	].filter((f) => fs.existsSync(f));

	it('keeps all src/main/crew and src/shared/crew modules 100% Electron-free', () => {
		expect(mainFiles.length).toBeGreaterThan(20);
		expect(sharedFiles.length).toBeGreaterThan(3);

		for (const file of [...mainFiles, ...sharedFiles]) {
			const rel = path.relative(REPO_ROOT, file);
			const code = stripComments(fs.readFileSync(file, 'utf8'));
			expect(code, `${rel} must not import electron`).not.toMatch(
				/\bfrom\s+['"]electron['"]|\brequire\s*\(\s*['"]electron['"]\s*\)/
			);
		}
	});

	it('keeps src/shared/crew pure and preserves mirror & ledger source invariants', () => {
		const forbiddenShared =
			/\bfrom\s+['"](?:electron|react|react-dom|better-sqlite3|node:|fs|path|os|child_process|crypto|url|stream|net|http|https|\.\.\/main|\.\.\/renderer)/;
		for (const file of sharedFiles) {
			const rel = path.relative(REPO_ROOT, file);
			const code = stripComments(fs.readFileSync(file, 'utf8'));
			expect(code, `${rel} must stay runtime-pure`).not.toMatch(forbiddenShared);
		}

		const mirrorCode = stripComments(
			fs.readFileSync(path.join(REPO_ROOT, 'src/main/crew/federation-crew-mirror.ts'), 'utf8')
		);
		expect(mirrorCode).not.toMatch(/better-sqlite3|crew-cache-db|from\s+['"]fs['"]|child_process/);

		const crewIpcSrc = fs.readFileSync(
			path.join(REPO_ROOT, 'src/main/ipc/handlers/crew.ts'),
			'utf8'
		);
		expect(crewIpcSrc).toContain(
			'markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationPeers)'
		);
		expect(crewIpcSrc).toContain(
			'markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationSnapshot)'
		);

		expect(
			fs.existsSync(path.join(REPO_ROOT, 'src/main/crew/ingestors/crew-ledger-reader.ts')),
			'src/main/crew/ingestors/crew-ledger-reader.ts must not exist'
		).toBe(false);

		for (const file of mainFiles) {
			const rel = path.relative(REPO_ROOT, file);
			const code = stripComments(fs.readFileSync(file, 'utf8'));
			expect(code, `${rel} must not open or reference ledger.db`).not.toMatch(/ledger\.db/);
		}

		for (const rel of [
			'src/main/index.ts',
			'src/main/app-lifecycle/quit-handler.ts',
			'src/main/ipc/handlers/crew.ts',
			'src/main/web-server/handlers/messageHandlers/crew.ts',
		]) {
			const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
			expect(src, `${rel} must not statically import ./crew`).not.toMatch(
				/^\s*import\s+(?!type\b)[^;]*?from\s+['"][^'"]*\/crew(?:\/(?:index|crew-service))?['"]/m
			);
		}
	});

	it('enforces zero em/en dashes across Crew backend, shared, and renderer sources', () => {
		for (const file of [...mainFiles, ...sharedFiles, ...rendererFiles]) {
			const rel = path.relative(REPO_ROOT, file);
			const src = fs.readFileSync(file, 'utf8');
			expect(src, `${rel} must not contain em/en dashes`).not.toMatch(/[\u2013\u2014]/);
		}
	});

	it('enforces zero hardcoded hex colors and zero bare outline-none in Crew renderer components', () => {
		expect(rendererFiles.length).toBeGreaterThan(10);

		for (const file of rendererFiles) {
			const rel = path.relative(REPO_ROOT, file);
			const code = stripComments(fs.readFileSync(file, 'utf8'));
			expect(code, `${rel} must use theme tokens instead of hardcoded hex`).not.toMatch(
				/#[0-9a-fA-F]{3,8}\b/
			);
			const outlineLines = code
				.split('\n')
				.filter(
					(line) => /\boutline-none\b/.test(line) && !/\bfocus(?:-visible)?:ring\b/.test(line)
				);
			expect(outlineLines, `${rel} must pair outline-none with a focus ring`).toEqual([]);
		}
	});
});
