/**
 * The real ONNX host process for tests that run from source.
 *
 * `OnnxHost` forks `onnx-host-entry.js` beside its own module, a file only the
 * build produces. Under vitest that module is the TypeScript source, so the
 * entry is missing and every graph fails to open. This bundles the entry with
 * esbuild once and points the fork there, so a test still runs the real process
 * and its transport:
 *
 *   vi.mock('../../../main/utils/worker-isolation', async (importOriginal) =>
 *     (await import('../../helpers/onnxHostProcess')).workerIsolationWithBuiltOnnxHost(
 *       await importOriginal<typeof import('../../../main/utils/worker-isolation')>()
 *     )
 *   );
 *
 * Any other child starts unchanged.
 */

import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { buildSync } from 'esbuild';
import type * as WorkerIsolation from '../../main/utils/worker-isolation';

const HOST_SOURCE = path.resolve(__dirname, '../../main/local-models/runtime/onnx-host-entry.ts');
const BUILT_HOST_NAME = 'onnx-host-entry.js';

let builtHost: string | null = null;

/** Bundle the host entry once per test file. It must not reach Electron, so nothing is external. */
function buildOnnxHost(): string {
	if (builtHost) return builtHost;
	const outfile = path.join(mkdtempSync(path.join(tmpdir(), 'maestro-onnx-host-')), 'host.cjs');
	buildSync({
		entryPoints: [HOST_SOURCE],
		outfile,
		bundle: true,
		platform: 'node',
		format: 'cjs',
	});
	builtHost = outfile;
	return outfile;
}

/** `worker-isolation` with `forkNodeChild` sending the ONNX host to the bundled entry. */
export function workerIsolationWithBuiltOnnxHost(
	actual: typeof WorkerIsolation
): typeof WorkerIsolation {
	return {
		...actual,
		forkNodeChild: (script) =>
			actual.forkNodeChild(path.basename(script) === BUILT_HOST_NAME ? buildOnnxHost() : script),
	};
}
