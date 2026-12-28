import { useEffect, useState } from 'react';
import type { CodexAccountAccess } from '../../../shared/codexCyberAccess';

/**
 * One Codex agent's access data, read from the agent's OWN `CODEX_HOME`: which
 * models take which Cyber Access program, plus config.toml's `daybreak` and
 * `model` defaults. `null` while loading, for a non-Codex agent, or an SSH
 * agent; `models` inside is `null` when Codex has not written its cache yet.
 *
 * Re-read only when the inputs that pick the account change: the agent's
 * `CODEX_HOME`, and whether it has env vars of its own at all (an agent's own
 * set REPLACES the provider-level set, so adding any var can change the
 * account). Typing in an unrelated var's value does not refetch. `reloadKey`
 * re-reads the same account when it changes, keeping the old answer until then.
 */
export function useCodexModelAccess(
	toolType: string | null | undefined,
	customEnvVars: Record<string, string> | undefined,
	sshRemote: boolean,
	reloadKey?: unknown
): CodexAccountAccess | null {
	const [access, setAccess] = useState<CodexAccountAccess | null>(null);
	const enabled = toolType === 'codex' && !sshRemote;
	const hasOwnVars = !!customEnvVars && Object.keys(customEnvVars).length > 0;
	const codexHome = customEnvVars?.CODEX_HOME;
	// The latest vars, read inside the effect without making it depend on the
	// record's identity (it is rebuilt on every keystroke).
	const varsForRequest = hasOwnVars ? customEnvVars : undefined;

	// Another account's answer must not outlive the switch to this one.
	useEffect(() => setAccess(null), [enabled, hasOwnVars, codexHome]);

	useEffect(() => {
		if (!enabled) return;
		const getCodexModelAccess = window.maestro?.agents?.getCodexModelAccess;
		if (!getCodexModelAccess) return;
		let cancelled = false;
		void getCodexModelAccess({ customEnvVars: varsForRequest })
			.then((result) => {
				if (!cancelled) setAccess(result && typeof result === 'object' ? result : null);
			})
			.catch(() => {
				// Compatibility hints are advisory; the settings still save without them.
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, hasOwnVars, codexHome, reloadKey]);

	return access;
}
