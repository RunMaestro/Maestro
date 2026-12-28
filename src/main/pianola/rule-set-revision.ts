import { createHash } from 'crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import type { PianolaRule } from '../../shared/pianola/types';

/** Identity of a rule set. A standing approval to hand out tasks names the one it was given for. */
export function pianolaRuleSetRevision(rules: readonly PianolaRule[]): string {
	return createHash('sha256').update(canonicalJson(rules)).digest('hex');
}
