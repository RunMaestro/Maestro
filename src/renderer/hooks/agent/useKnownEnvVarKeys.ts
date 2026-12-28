import { EMPTY_KNOWN_ENV_VAR_KEYS, type KnownEnvVarKeys } from '../../../shared/envVarCatalog';
import { isStringArray, useOptionalIpcResource } from './useOptionalIpcResource';

function toKnownEnvVarKeys(value: unknown): KnownEnvVarKeys | null {
	if (!value || typeof value !== 'object') return null;
	if (!('byProvider' in value) || !('global' in value)) return null;
	if (!isStringArray(value.global)) return null;
	const byProvider = value.byProvider;
	if (!byProvider || typeof byProvider !== 'object') return null;
	return Object.values(byProvider).every(isStringArray) ? (value as KnownEnvVarKeys) : null;
}

/**
 * Env-var names the user has already set, for the editors' name suggestions.
 *
 * Read once per mount: names change only when someone edits an env var, and the
 * editor doing that already has the row in front of it.
 */
export function useKnownEnvVarKeys(enabled = true): KnownEnvVarKeys {
	return useOptionalIpcResource(
		enabled,
		EMPTY_KNOWN_ENV_VAR_KEYS,
		() => window.maestro?.agents?.getKnownEnvVarKeys,
		toKnownEnvVarKeys
	);
}
