import { EMPTY_KNOWN_AUTH_DIRS, type KnownAuthDirs } from '../../../shared/authPaths';
import { isStringArray, useOptionalIpcResource } from './useOptionalIpcResource';

/**
 * The bridge payload as a complete `KnownAuthDirs`, or `null` when it is
 * malformed. `grokHomes` is optional on the wire (a payload without it offers
 * no Grok suggestions) so the picker never reads an absent list.
 */
function toKnownAuthDirs(value: unknown): KnownAuthDirs | null {
	if (!value || typeof value !== 'object') return null;
	if (!('claudeConfigDirs' in value) || !('codexHomes' in value)) return null;
	if (!isStringArray(value.claudeConfigDirs) || !isStringArray(value.codexHomes)) return null;
	const grokHomes = 'grokHomes' in value ? value.grokHomes : [];
	if (!isStringArray(grokHomes)) return null;
	return { claudeConfigDirs: value.claudeConfigDirs, codexHomes: value.codexHomes, grokHomes };
}

export function useKnownAuthDirs(enabled = true): KnownAuthDirs {
	return useOptionalIpcResource(
		enabled,
		EMPTY_KNOWN_AUTH_DIRS,
		() => window.maestro?.agents?.getKnownAuthDirs,
		toKnownAuthDirs
	);
}
