/**
 * Automatic project dev-server detector.
 *
 * Inspects a project working directory (config overrides, package.json,
 * Python/Go/Rust/Ruby manifests, or static HTML roots) and infers the best
 * command, framework, and default port so Maestro can start a dev server
 * without manual configuration.
 */

import fs from 'fs';
import path from 'path';
import type { DetectedDevCommand, DevServerFramework } from '../../shared/devServer';
import { isValidDevServerPort } from '../../shared/devServer';

interface MaestroDevServerConfigFile {
	command?: unknown;
	port?: unknown;
	label?: unknown;
	staticRoot?: unknown;
}

function fileExists(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function dirExists(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function extractExplicitScriptPort(scriptBody: string): number | null {
	const match = /(?:--port|\b-p)\s*(?:=|\s)\s*(\d{2,5})\b|\bPORT=(\d{2,5})\b/i.exec(scriptBody);
	if (!match) return null;
	const raw = Number(match[1] ?? match[2]);
	return isValidDevServerPort(raw) ? raw : null;
}

const NESTED_PREVIEW_SUBDIRS = [
	'preview',
	'web',
	'frontend',
	'client',
	'app',
	'ui',
	'site',
] as const;

function readTextSafe(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, 'utf-8');
	} catch {
		return null;
	}
}

function detectPackageManager(cwd: string): 'bun' | 'pnpm' | 'yarn' | 'npm' {
	if (fileExists(path.join(cwd, 'bun.lock')) || fileExists(path.join(cwd, 'bun.lockb'))) {
		return 'bun';
	}
	if (fileExists(path.join(cwd, 'pnpm-lock.yaml'))) {
		return 'pnpm';
	}
	if (fileExists(path.join(cwd, 'yarn.lock'))) {
		return 'yarn';
	}
	return 'npm';
}

function formatPackageManagerRun(pm: 'bun' | 'pnpm' | 'yarn' | 'npm', scriptName: string): string {
	if (pm === 'yarn') return `yarn ${scriptName}`;
	if (pm === 'npm' && scriptName === 'start') return 'npm start';
	return `${pm} run ${scriptName}`;
}

const NODE_SCRIPT_PRIORITY = ['dev', 'start:dev', 'serve', 'develop', 'preview', 'start'] as const;

function detectNodeFramework(
	deps: Record<string, unknown>,
	scriptBody: string
): { framework: DevServerFramework; name: string; defaultPort: number } {
	const has = (pkg: string) => pkg in deps;
	const lower = scriptBody.toLowerCase();

	if (has('next') || /\bnext\s+dev\b/.test(lower)) {
		return { framework: 'next', name: 'Next.js', defaultPort: 3000 };
	}
	if (has('nuxt') || /\bnuxt\s+dev\b/.test(lower)) {
		return { framework: 'nuxt', name: 'Nuxt', defaultPort: 3000 };
	}
	if (has('astro') || /\bastro\s+dev\b/.test(lower)) {
		return { framework: 'astro', name: 'Astro', defaultPort: 4321 };
	}
	if (has('@sveltejs/kit')) {
		return { framework: 'sveltekit', name: 'SvelteKit', defaultPort: 5173 };
	}
	if (has('@remix-run/dev') || has('@react-router/dev')) {
		return { framework: 'remix', name: 'Remix', defaultPort: 5173 };
	}
	if (has('vite') || /\bvite\b/.test(lower)) {
		return { framework: 'vite', name: 'Vite', defaultPort: 5173 };
	}
	if (has('react-scripts') || /\breact-scripts\s+start\b/.test(lower)) {
		return { framework: 'cra', name: 'Create React App', defaultPort: 3000 };
	}
	if (has('@angular/cli') || /\bng\s+serve\b/.test(lower)) {
		return { framework: 'angular', name: 'Angular', defaultPort: 4200 };
	}
	return { framework: 'node', name: 'Node', defaultPort: 3000 };
}

/**
 * Inspect `cwd` and return the highest-confidence dev server command, or null
 * when no runnable web/dev server configuration is found. Falls back to common
 * nested web/preview subdirectories (e.g. `preview/`, `web/`, `frontend/`) when
 * the workspace root itself has no runnable manifest.
 */
export function detectProjectDevServer(cwd: string): DetectedDevCommand | null {
	if (!cwd || !dirExists(cwd)) return null;

	const rootDetected = detectProjectDevServerInDir(cwd);
	if (rootDetected) return rootDetected;

	for (const sub of NESTED_PREVIEW_SUBDIRS) {
		const subDir = path.join(cwd, sub);
		if (!dirExists(subDir)) continue;
		const nested = detectProjectDevServerInDir(subDir);
		if (nested) {
			return {
				...nested,
				source: `${sub}/${nested.source}`,
				...(nested.command ? { runCwd: subDir } : {}),
			};
		}
	}

	return null;
}

function detectProjectDevServerInDir(cwd: string): DetectedDevCommand | null {
	// 1. Explicit project override: `.maestro/dev-server.json`
	const overridePath = path.join(cwd, '.maestro', 'dev-server.json');
	const overrideRaw = readTextSafe(overridePath);
	if (overrideRaw) {
		try {
			const parsed = JSON.parse(overrideRaw) as MaestroDevServerConfigFile;
			const command = typeof parsed.command === 'string' ? parsed.command.trim() : '';
			const defaultPort = isValidDevServerPort(parsed.port) ? parsed.port : null;
			const label =
				typeof parsed.label === 'string' && parsed.label.trim()
					? parsed.label.trim()
					: 'Custom dev server';
			if (command) {
				return {
					command,
					framework: 'custom',
					label,
					defaultPort,
					source: '.maestro/dev-server.json',
				};
			}
			if (typeof parsed.staticRoot === 'string' && parsed.staticRoot.trim()) {
				const resolvedCwd = (() => {
					try {
						return fs.realpathSync(path.resolve(cwd));
					} catch {
						return path.resolve(cwd);
					}
				})();
				const candidateRoot = path.resolve(resolvedCwd, parsed.staticRoot.trim());
				const canonicalCandidate = (() => {
					try {
						return fs.realpathSync(candidateRoot);
					} catch {
						return candidateRoot;
					}
				})();
				if (
					canonicalCandidate === resolvedCwd ||
					canonicalCandidate.startsWith(`${resolvedCwd}${path.sep}`)
				) {
					return {
						command: null,
						framework: 'static',
						label,
						defaultPort,
						source: '.maestro/dev-server.json',
						staticRoot: canonicalCandidate,
					};
				}
			}
		} catch {
			// Invalid override JSON - fall through to automatic detection.
		}
	}

	// 2. Node.js / JS / TS via package.json
	const pkgPath = path.join(cwd, 'package.json');
	const pkgRaw = readTextSafe(pkgPath);
	if (pkgRaw) {
		try {
			const pkg = JSON.parse(pkgRaw) as {
				scripts?: Record<string, unknown>;
				dependencies?: Record<string, unknown>;
				devDependencies?: Record<string, unknown>;
			};
			const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : null;
			if (scripts) {
				for (const scriptName of NODE_SCRIPT_PRIORITY) {
					const scriptBody = scripts[scriptName];
					if (typeof scriptBody !== 'string' || !scriptBody.trim()) continue;
					const pm = detectPackageManager(cwd);
					const deps = {
						...(pkg.dependencies ?? {}),
						...(pkg.devDependencies ?? {}),
					};
					const fw = detectNodeFramework(deps, scriptBody);
					const command = formatPackageManagerRun(pm, scriptName);
					const explicitPort = extractExplicitScriptPort(scriptBody);
					return {
						command,
						framework: fw.framework,
						label: `${fw.name} (${command})`,
						defaultPort: explicitPort ?? fw.defaultPort,
						source: `package.json#scripts.${scriptName}`,
					};
				}
			}
		} catch {
			// Malformed package.json - continue checking other ecosystems.
		}
	}

	// 3. Python frameworks (Django, FastAPI/Uvicorn, Flask)
	if (fileExists(path.join(cwd, 'manage.py'))) {
		return {
			command: 'python3 manage.py runserver 127.0.0.1:8000',
			framework: 'python-django',
			label: 'Django dev server',
			defaultPort: 8000,
			source: 'manage.py',
		};
	}

	const pyManifest =
		readTextSafe(path.join(cwd, 'pyproject.toml')) ??
		readTextSafe(path.join(cwd, 'requirements.txt')) ??
		'';
	const pyLower = pyManifest.toLowerCase();

	if (pyLower.includes('fastapi') || pyLower.includes('uvicorn')) {
		const entry = fileExists(path.join(cwd, 'main.py'))
			? 'main:app'
			: fileExists(path.join(cwd, 'app.py'))
				? 'app:app'
				: fileExists(path.join(cwd, 'src', 'main.py'))
					? 'src.main:app'
					: null;
		if (entry) {
			return {
				command: `uvicorn ${entry} --reload --host 127.0.0.1 --port 8000`,
				framework: 'python-uvicorn',
				label: `Uvicorn (${entry})`,
				defaultPort: 8000,
				source: fileExists(path.join(cwd, 'pyproject.toml'))
					? 'pyproject.toml'
					: 'requirements.txt',
			};
		}
	}

	if (pyLower.includes('flask')) {
		if (fileExists(path.join(cwd, 'app.py')) || fileExists(path.join(cwd, 'wsgi.py'))) {
			return {
				command: 'flask run --host 127.0.0.1 --port 5000',
				framework: 'python-flask',
				label: 'Flask dev server',
				defaultPort: 5000,
				source: fileExists(path.join(cwd, 'pyproject.toml'))
					? 'pyproject.toml'
					: 'requirements.txt',
			};
		}
	}

	// 4. Ruby on Rails
	if (fileExists(path.join(cwd, 'Gemfile')) && fileExists(path.join(cwd, 'bin', 'rails'))) {
		return {
			command: 'bin/rails server -b 127.0.0.1 -p 3000',
			framework: 'ruby',
			label: 'Rails server',
			defaultPort: 3000,
			source: 'bin/rails',
		};
	}

	// 5. Go
	if (fileExists(path.join(cwd, 'go.mod')) && fileExists(path.join(cwd, 'main.go'))) {
		return {
			command: 'go run .',
			framework: 'go',
			label: 'Go server (go run .)',
			defaultPort: 8080,
			source: 'go.mod',
		};
	}

	// 6. Rust web projects
	const cargoRaw = readTextSafe(path.join(cwd, 'Cargo.toml'));
	if (cargoRaw) {
		if (fileExists(path.join(cwd, 'Trunk.toml'))) {
			return {
				command: 'trunk serve --address 127.0.0.1 --port 8080',
				framework: 'rust',
				label: 'Trunk (Rust WASM)',
				defaultPort: 8080,
				source: 'Trunk.toml',
			};
		}
		if (/\b(?:axum|actix-web|rocket|warp|leptos|dioxus)\b/i.test(cargoRaw)) {
			return {
				command: 'cargo run',
				framework: 'rust',
				label: 'Rust server (cargo run)',
				defaultPort: 8080,
				source: 'Cargo.toml',
			};
		}
	}

	// 7. Static HTML site fallback - served by Maestro's built-in loopback static server
	const staticCandidates: Array<{ rel: string; dir: string }> = [
		{ rel: 'index.html', dir: cwd },
		{ rel: 'public/index.html', dir: path.join(cwd, 'public') },
		{ rel: 'dist/index.html', dir: path.join(cwd, 'dist') },
	];
	for (const candidate of staticCandidates) {
		if (fileExists(path.join(cwd, candidate.rel))) {
			return {
				command: null,
				framework: 'static',
				label: `Static server (${candidate.rel})`,
				defaultPort: null,
				source: candidate.rel,
				staticRoot: candidate.dir,
			};
		}
	}

	return null;
}
