/**
 * Vite config for the Maestro Web-Desktop bundle.
 *
 * Builds the same src/renderer tree that Electron loads, but for the browser,
 * by aliasing `electron` and `@sentry/electron/renderer` to web-side shims.
 * window.maestro is populated by the preload factories (which run unchanged
 * under the alias) and ipcRenderer.invoke calls become bridge.invoke WS frames.
 *
 * Output: dist/web-desktop/
 */

import { defineConfig, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'path';
import { readFileSync } from 'fs';
import { execSync } from 'child_process';
import { excalidrawAssetsPlugin } from './scripts/vite-excalidraw-assets';
import { wordmarkPlugin } from './scripts/vite-wordmark-plugin.mts';

const packageJson = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
const appVersion = process.env.VITE_APP_VERSION || packageJson.version;

// Get the first 8 chars of the git commit hash. Honors VITE_COMMIT_HASH when set
// (CI builds from a tarball / shallow checkout where `git rev-parse` may fail),
// otherwise reads it from the local repo. Empty string when neither is available.
// Mirrors vite.config.mts's getCommitHash().
function getCommitHash(): string {
	if (process.env.VITE_COMMIT_HASH) {
		return process.env.VITE_COMMIT_HASH.trim().slice(0, 8);
	}
	try {
		return execSync('git rev-parse HEAD', { encoding: 'utf-8' }).trim().slice(0, 8);
	} catch {
		return '';
	}
}

/**
 * Serve and emit the bundled webfonts.
 *
 * The renderer's stylesheet (shared with this build) references `/fonts/*.woff2`,
 * but those live in the RENDERER's public dir and Vite allows only one
 * `publicDir` per config - this one is already pointed at `src/web/public` for
 * the PWA assets. Without this the web client silently falls back to whatever
 * the OS has, which is the exact divergence between desktop and web that
 * bundling the fonts was meant to remove.
 */
function bundledFontsPlugin(): PluginOption {
	const fontsDir = path.join(__dirname, 'src/renderer/public/fonts');
	return {
		name: 'maestro-bundled-fonts',
		enforce: 'post',
		// Dev: map the request path onto the renderer's public dir.
		configureServer(server) {
			server.middlewares.use('/fonts', (req, res, next) => {
				const name = path.basename(req.url ?? '');
				const file = path.join(fontsDir, name);
				if (!name.endsWith('.woff2') || !fs.existsSync(file)) return next();
				res.setHeader('Content-Type', 'font/woff2');
				res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
				fs.createReadStream(file).pipe(res);
			});
		},
		// Build: emit each file so the Fastify server ships them alongside the app.
		generateBundle(_options, bundle) {
			if (!fs.existsSync(fontsDir)) return;
			for (const name of fs.readdirSync(fontsDir)) {
				if (!name.endsWith('.woff2')) continue;
				this.emitFile({
					type: 'asset',
					fileName: `assets/fonts/${name}`,
					source: fs.readFileSync(path.join(fontsDir, name)),
				});
			}

			// The shared renderer stylesheet uses /fonts/* so Electron can serve the
			// files from its app root. A leading slash escapes the web server's
			// security-token prefix, however. Keep the shared source unchanged and
			// make only this bundle's CSS resolve fonts beside the emitted assets.
			for (const asset of Object.values(bundle)) {
				if (asset.type !== 'asset' || !asset.fileName.endsWith('.css')) continue;
				if (typeof asset.source !== 'string') continue;
				asset.source = asset.source.replace(/url\((['"]?)\/fonts\//g, 'url($1./fonts/');
			}
		},
	};
}

/** The A Cappella reference client's own page: no renderer, and no boot splash. */
const ACAPPELLA_CLIENT_PAGE = path.join(__dirname, 'src/web-desktop/acappella-client/index.html');

export default defineConfig(({ mode }) => ({
	plugins: [
		react(),
		wordmarkPlugin([ACAPPELLA_CLIENT_PAGE]),
		bundledFontsPlugin(),
		excalidrawAssetsPlugin(__dirname),
	],

	root: path.join(__dirname, 'src/web-desktop'),
	// Copy the PWA assets (manifest.json, service worker, icons/) from the shared
	// public dir into the bundle output so the Fastify server can serve them
	// alongside the app. This is the only surviving consumer of src/web/public
	// after the legacy mobile bundle was retired.
	publicDir: path.join(__dirname, 'src/web/public'),
	base: './',

	define: {
		__APP_VERSION__: JSON.stringify(appVersion),
		__COMMIT_HASH__: JSON.stringify(getCommitHash()),
		// The renderer's main.tsx reads this before initializing Sentry. The browser
		// build shims Sentry out entirely, so it never reports crashes; defining it
		// false keeps the reference from throwing at runtime.
		__CRASH_REPORTING_BUILD__: 'false',
		'process.env.NODE_ENV': JSON.stringify(mode === 'production' ? 'production' : 'development'),
	},

	oxc: {
		drop: mode === 'production' ? ['console', 'debugger'] : [],
	},

	resolve: {
		alias: {
			// Aliases for the renderer's own imports.
			'@renderer': path.join(__dirname, 'src/renderer'),
			'@web': path.join(__dirname, 'src/web'),
			'@shared': path.join(__dirname, 'src/shared'),
			// Critical: redirect Electron + Sentry imports to web shims.
			electron: path.join(__dirname, 'src/web-desktop/electron-shim.ts'),
			'@sentry/electron/renderer': path.join(__dirname, 'src/web-desktop/sentry-shim.ts'),
			'@sentry/electron': path.join(__dirname, 'src/web-desktop/sentry-shim.ts'),
		},
	},

	build: {
		outDir: path.join(__dirname, 'dist/web-desktop'),
		emptyOutDir: true,
		sourcemap: process.env.MAESTRO_WEB_SOURCEMAPS === '1',
		// Never inline fonts as data: URIs so bundled webfonts stay cacheable files.
		assetsInlineLimit: (filePath: string) =>
			/\.(woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined,
		rolldownOptions: {
			input: {
				main: path.join(__dirname, 'src/web-desktop/index.html'),
				// The A Cappella reference client: a second, self-contained page in the
				// same bundle. It shares nothing with the renderer beyond the shared
				// protocol modules, which is the point - it is the independent endpoint
				// the desktop's WebRTC transport is tested against.
				'acappella-client': ACAPPELLA_CLIENT_PAGE,
			},
			// Mirror vite.config.mts's skip-xterm-minify guard so xterm's pre-minified CSI
			// parser is never double-minified in web-desktop / Maestro Lite either.
			plugins: (() => {
				const xtermPreMinifyCache = new Map<string, string>();
				const placeholderRe = /([\w./-]+)-!~\{\d+\}~\.([a-z]+)/g;
				return [
					{
						name: 'skip-xterm-minify',
						renderChunk(code: string, chunk: { name: string }) {
							if (chunk.name === 'vendor-xterm') {
								xtermPreMinifyCache.set(chunk.name, code);
							}
							return null;
						},
						generateBundle(
							_options: unknown,
							bundle: Record<
								string,
								{ type: string; name?: string; fileName: string; code?: string; map?: unknown }
							>
						) {
							for (const asset of Object.values(bundle)) {
								if (
									asset.type !== 'chunk' ||
									!asset.name ||
									!xtermPreMinifyCache.has(asset.name) ||
									typeof asset.code !== 'string'
								) {
									continue;
								}
								const preMinified = xtermPreMinifyCache.get(asset.name)!;
								const resolvedSource = asset.code;
								let fixed = preMinified;
								const seen = new Set<string>();
								for (const match of preMinified.matchAll(placeholderRe)) {
									const placeholder = match[0];
									if (seen.has(placeholder)) continue;
									seen.add(placeholder);
									const prefix = match[1];
									const ext = match[2];
									const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
									const resolvedMatch = resolvedSource.match(
										new RegExp(`${escapedPrefix}-([\\w-]+)\\.${ext}`)
									);
									if (!resolvedMatch) {
										throw new Error(
											`skip-xterm-minify: could not resolve placeholder ${placeholder} ` +
												`in ${asset.fileName} - Rolldown internals may have changed.`
										);
									}
									fixed = fixed.split(placeholder).join(`${prefix}-${resolvedMatch[1]}.${ext}`);
								}
								asset.code = fixed;
								asset.map = null;
								delete bundle[`${asset.fileName}.map`];
							}
							xtermPreMinifyCache.clear();
						},
					},
				];
			})(),
			output: {
				// Coalesce Rolldown's icon & vendor micro-chunks (120+ tiny lucide icon
				// files that stall HTTP/1.1 connections over 5G/Tailscale) while keeping
				// heavy lazy modals and terminal/markdown/vendor chunks cleanly split
				// without creating circular app-class chunks.
				codeSplitting: {
					groups: [
						{
							name: 'vendor-katex',
							test: /node_modules[\\/](rehype-katex|katex)([\\/]|$)/,
							priority: 45,
							includeDependenciesRecursively: false,
						},
						{
							name: 'vendor-react',
							test: /node_modules[\\/](react-dom|react[\\/]|react-is|scheduler)/,
							priority: 40,
						},
						{
							name: 'vendor-xterm',
							test: /node_modules[\\/](@xterm|xterm)/,
							priority: 40,
						},
						{
							name: 'vendor-markdown',
							test: /node_modules[\\/](react-markdown|remark-|rehype-(?!katex)|unified|unist-|mdast-|hast-|micromark)/,
							priority: 40,
						},
						{
							name: 'vendor-icons',
							test: /node_modules[\\/]lucide-react/,
							priority: 35,
						},
						// Keep CJS-heavy libraries isolated so their interop helpers never land
						// in unrelated lazy chunks.
						{
							name: 'vendor-dayjs',
							test: /node_modules[\\/]dayjs/,
							priority: 30,
						},
						{
							name: 'vendor-khroma',
							test: /node_modules[\\/]khroma/,
							priority: 30,
						},
						// Collapse ~150 tiny (<5KB) shared helper/store/hook micro-chunks into
						// 4 cycle-free chunks so HTTP/1.1 cold boot over 5G/Tailscale finishes
						// in ~35 requests instead of 180+, while excluding lazy-only subtrees
						// (Dataview vendor, markdown pipeline, Shiki, Sentry, exports, viewers,
						// lazy modal hooks) so they are never hoisted into eager boot chunks.
						{
							name: 'app-shared',
							test: /[\\/]src[\\/]shared[\\/](?!(dataview[\\/]|sqlite[\\/]|parquet[\\/]|computer-history[\\/]|markdownPlugins|remark|mermaid|convertBracketMath|normalizeChatDisplayMath))/,
							minShareCount: 2,
							priority: 20,
						},
						{
							name: 'app-utils',
							test: /[\\/]src[\\/]renderer[\\/](utils|constants)[\\/](?!(shiki[\\/]|tabExport|htmlConversationExport|groupChatExport|remark|markdownConfig|markdownPlugins|sentry|jqFilter|gitDiffParser|diffReviewComments|gitGraphLayout|gitLogSearch|recallSearch|imageExport|svgViewBox|diagramLabelContrast|xyChartAxisLabels|dataviewSyntax))/,
							minShareCount: 2,
							priority: 20,
						},
						{
							name: 'app-stores',
							test: /[\\/]src[\\/]renderer[\\/]stores[\\/]/,
							minShareCount: 2,
							priority: 18,
						},
						{
							name: 'app-hooks',
							test: /[\\/]src[\\/]renderer[\\/]hooks[\\/](?!(symphony[\\/]|batch[\\/](useAutoRunMarkdown|inlineWizard[\\/]|useGoalDrivenConfig|useSpecDrivenConfig|usePlaybookManagement|usePromptComposerState|useTaskSelectionRecommendation|useWorktreeRunTarget|useWorktreeValidation|useMarketplace|useInlineWizard)|file[\\/](useLiveDataviewResult|useDataviewJsRunPolicy)|cue[\\/](usePipeline|useCueAiChat|useCueGraphData)|agent[\\/](useSessionViewer|useSessionPagination|useAgentSessionManagement)))/,
							minShareCount: 2,
							priority: 15,
						},
					],
				},
			},
		},
		target: 'es2020',
		minify: mode === 'production' ? 'esbuild' : false,
		cssMinify: 'esbuild',
	},

	server: {
		port: 5176,
		strictPort: true,
	},

	css: { devSourcemap: true },
	optimizeDeps: { include: ['react', 'react-dom'] },
}));
