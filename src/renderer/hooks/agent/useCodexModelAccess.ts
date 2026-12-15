import { useEffect, useState } from 'react';
import type { CodexModelAccess } from '../../../shared/codexCyberAccess';

/**
 * One Codex agent's per-model access data (which models accept Daybreak), read
 * from the agent's OWN `CODEX_HOME`. `null` while loading, for a non-Codex
 * agent, an SSH agent, or an account whose Codex has not written its cache yet.
 *
 * Re-read only when the inputs that pick the account change: the agent's
 * `CODEX_HOME`, and whether it has env vars of its own at all (an agent's own
 * set REPLACES the provider-level set, so adding any var can change the
 * account). Typing in an unrelated var's value does not refetch.
 */
export function useCodexModelAccess(
	toolType: string | null | undefined,
	customEnvVars: Record<string, string> | undefined,
	sshRemote: boolean
): CodexModelAccess[] | null {
	const [catalog, setCatalog] = useState<CodexModelAccess[] | null>(null);
	const enabled = toolType === 'codex' && !sshRemote;
	const hasOwnVars = !!customEnvVars && Object.keys(customEnvVars).length > 0;
	const codexHome = customEnvVars?.CODEX_HOME;
	// The latest vars, read inside the effect without making it depend on the
	// record's identity (it is rebuilt on every keystroke).
	const varsForRequest = hasOwnVars ? customEnvVars : undefined;

	useEffect(() => {
		setCatalog(null);
		if (!enabled) return;
		const getCodexModelAccess = window.maestro?.agents?.getCodexModelAccess;
		if (!getCodexModelAccess) return;
		let cancelled = false;
		void getCodexModelAccess({ customEnvVars: varsForRequest })
			.then((models) => {
				if (!cancelled) setCatalog(Array.isArray(models) ? models : null);
			})
			.catch(() => {
				// Compatibility hints are advisory; the settings still save without them.
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, hasOwnVars, codexHome]);

	return catalog;
}
