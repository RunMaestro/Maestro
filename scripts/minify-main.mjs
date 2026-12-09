/**
 * In-place esbuild minifier for compiled main-process and shared JS files.
 *
 * Preserves every file path, export name, and `__dirname` resolution while
 * stripping comments, whitespace, and dead branches to shrink app.asar and
 * speed up V8 script parsing on cold start.
 */

import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const ROOTS = [path.join(rootDir, 'dist', 'main'), path.join(rootDir, 'dist', 'shared')];

function collectJsFiles(dir, out) {
	if (!fs.existsSync(dir)) return;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectJsFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith('.js')) {
			out.push(full);
		}
	}
}

async function run() {
	const t0 = performance.now();
	const files = [];
	for (const root of ROOTS) collectJsFiles(root, files);

	let beforeBytes = 0;
	let afterBytes = 0;
	const CONCURRENCY = 24;
	let cursor = 0;

	async function worker() {
		while (cursor < files.length) {
			const filePath = files[cursor++];
			const source = await fs.promises.readFile(filePath, 'utf8');
			beforeBytes += Buffer.byteLength(source, 'utf8');
			const result = await esbuild.transform(source, {
				loader: 'js',
				minify: true,
				target: 'node22',
				legalComments: 'none',
			});
			afterBytes += Buffer.byteLength(result.code, 'utf8');
			await fs.promises.writeFile(filePath, result.code, 'utf8');
		}
	}

	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));
	const elapsed = (performance.now() - t0).toFixed(0);
	const savedMB = ((beforeBytes - afterBytes) / 1048576).toFixed(2);
	console.log(
		`[minify-main] minified ${files.length} files in ${elapsed}ms: ` +
			`${(beforeBytes / 1048576).toFixed(2)} MB -> ${(afterBytes / 1048576).toFixed(2)} MB (-${savedMB} MB)`
	);
}

run().catch((err) => {
	console.error('[minify-main] failed:', err);
	process.exit(1);
});
