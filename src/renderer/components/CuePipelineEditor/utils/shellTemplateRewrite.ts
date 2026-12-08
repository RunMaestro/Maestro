/**
 * Quote-aware rewrite of raw `{{CUE_*}}` shell template placeholders to POSIX
 * environment variable expansions, backed by the shared `ShellQuoteTracker`
 * in `src/shared/shellTemplateVariables.ts`.
 */

import { rewriteShellCueVariablesToEnv } from '../../../../shared/shellTemplateVariables';

export function rewriteShellTemplateVarsToEnv(shell: string): string | null {
	return rewriteShellCueVariablesToEnv(shell);
}
