import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { canonicalJson } from '../../canonicalJson';
import type { RecordOrigin, TranslationArtifact, TranslationIdentity } from './types';

export function translationHash(bytes: string | Buffer): string {
	return createHash('sha256').update(bytes).digest('hex');
}

export function recordKey(origin: RecordOrigin): string {
	return canonicalJson(origin);
}

export function nativeRecordKey(
	identity: TranslationIdentity,
	sessionId: string,
	eventId: string
): string {
	return recordKey({
		provider: identity.provider,
		account: translationHash(identity.accountRoot),
		sessionId,
		eventId,
	});
}

/**
 * The folder a Claude or Codex native transcript is confined to when Maestro reads it, stages
 * it, reads it back or rolls it back. Claude's is its canonical projects folder (`nativeSessionRoot`). Codex's
 * is `<account>/sessions`, the folder Codex itself reads and writes: a user who links it to a
 * shared folder (two `CODEX_HOME` accounts, one history) keeps working, while a link INSIDE it
 * that leaves that folder is still refused. Confining to the account itself refused the shared
 * folder outright, since every rollout realpaths outside the account. Grok has its own root.
 */
export function nativeTranscriptRoot(
	identity: Pick<TranslationIdentity, 'provider' | 'accountRoot' | 'nativeSessionRoot'>,
	paths: Pick<typeof path, 'join'> = path
): string {
	if (identity.nativeSessionRoot) return identity.nativeSessionRoot;
	return identity.provider === 'codex'
		? paths.join(identity.accountRoot, 'sessions')
		: identity.accountRoot;
}

export function translationArtifact(
	kind: TranslationArtifact['kind'],
	sourcePath: string,
	relativePath: string,
	bytes: Buffer,
	scope: TranslationArtifact['scope'] = 'project'
): TranslationArtifact {
	const sha256 = translationHash(bytes);
	return {
		id: translationHash(canonicalJson({ kind, sourcePath })),
		kind,
		sourcePath,
		originPath: sourcePath,
		relativePath,
		sha256,
		originSha256: sha256,
		bytesBase64: bytes.toString('base64'),
		scope,
	};
}
