/**
 * Unit-test guard for folder trust (src/shared/maestro-lib/launch/folder-trust.ts).
 *
 * Every local spawn passes `startTurn`, which merges the spawn's folder into the
 * provider's trust file under the REAL home directory (`~/.qwen`,
 * `~/.gemini/antigravity-cli`). Many suites run the real `startTurn` over a
 * mocked `child_process` with a `qwen` or `agy` command, so without this a test
 * run would write the developer's own trust files. The env-var half
 * (`folderTrustEnv`) stays real: it only shapes the spawn env.
 *
 * folder-trust.test.ts loads the real module with `vi.importActual` and points
 * it at a temp home.
 */
import { vi } from 'vitest';

vi.mock('../shared/maestro-lib/launch/folder-trust', async (importOriginal) => ({
	...(await importOriginal<typeof import('../shared/maestro-lib/launch/folder-trust')>()),
	ensureFolderTrust: vi.fn(() => null),
}));
