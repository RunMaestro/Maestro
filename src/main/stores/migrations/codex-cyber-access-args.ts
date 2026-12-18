/**
 * Codex Cyber Access Program: move a legacy flag out of Custom Arguments.
 *
 * Before `Session.cyberAccessProgram` existed, a Codex agent asked for Daybreak
 * with `--cyber-access-program <value>` typed into its Custom Arguments. That
 * string is invisible to the model checks and the CLI, so this moves the value
 * into the typed field and removes the flag from `customArgs`. A value Codex
 * does not accept is dropped with the flag (it could only fail the launch).
 *
 * A typed field that is already set wins: the flag is still removed, since
 * `buildAgentArgs` would drop it at launch anyway.
 *
 * No marker: the scan is cheap and a no-op once no agent carries the flag, so
 * it also heals an agent edited by a build that predates the field.
 */

import { logger } from '../../utils/logger';
import { getSessionsStore } from '../getters';
import type { StoredSession } from '../types';
import { extractCodexCyberAccessFromArgs } from '../../../shared/codexCyberAccess';

export function migrateCodexCyberAccessArgs(): void {
	const sessionsStore = getSessionsStore();
	const sessions = sessionsStore.get('sessions', []) as StoredSession[];

	const moved: string[] = [];
	const nextSessions = sessions.map((session) => {
		if (session.toolType !== 'codex' || typeof session.customArgs !== 'string') return session;
		const { program, rest, found } = extractCodexCyberAccessFromArgs(session.customArgs);
		if (!found) return session;
		moved.push(`${session.name} (${program ?? 'invalid value dropped'})`);
		const next: StoredSession = { ...session, customArgs: rest || undefined };
		if (!next.customArgs) delete next.customArgs;
		if (!session.cyberAccessProgram && program) next.cyberAccessProgram = program;
		return next;
	});

	if (moved.length === 0) return;
	sessionsStore.set('sessions', nextSessions);
	logger.info(
		`Moved --cyber-access-program out of Custom Arguments into the Cyber Access setting for ${moved.length} Codex agent(s): ${moved.join(', ')}`,
		'Migration'
	);
}
