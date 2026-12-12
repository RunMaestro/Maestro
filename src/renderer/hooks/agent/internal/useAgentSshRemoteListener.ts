/**
 * useAgentSshRemoteListener - registers `window.maestro.process.onSshRemote`
 *
 * Stamps `sshRemote` info on the session. When a new remote attaches and the
 * session is not yet flagged as a git repo, fires an async `gitService.isRepo`
 * probe; if the probe succeeds, branches/tags are fetched against the remote
 * and the session's git refs are updated.
 *
 * Skips no-op renders when the same remote is already attached.
 */

import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { gitService } from '../../../services/git';
import { agentIdFromProcessSessionId, useOwnedProcessEvent } from './useOwnedSessionGate';

export function useAgentSshRemoteListener(): void {
	useOwnedProcessEvent(
		'onSshRemote',
		(sessionId: string, sshRemote: { id: string; name: string; host: string } | null) => {
			const actualSessionId = agentIdFromProcessSessionId(sessionId);
			const existing = getSessionById(actualSessionId);
			if (!existing) return;

			// Snapshot BEFORE updating so a duplicate event for the same remote doesn't re-probe.
			const previousSshRemoteId = existing.sshRemote?.id;

			updateSessionWith(actualSessionId, (s) => {
				if (s.sshRemote?.id === sshRemote?.id) return s;
				return {
					...s,
					sshRemote: sshRemote ?? undefined,
					sshRemoteId: sshRemote?.id,
				};
			});

			if (sshRemote?.id && previousSshRemoteId !== sshRemote.id) {
				const session = getSessionById(actualSessionId);
				if (session && !session.isGitRepo) {
					const remoteCwd = session.sessionSshRemoteConfig?.workingDirOverride || session.cwd;
					void (async () => {
						const isGitRepo = await gitService.isRepo(remoteCwd, sshRemote.id);
						if (!isGitRepo) return;

						const [gitBranches, gitTags] = await Promise.all([
							gitService.getBranches(remoteCwd, sshRemote.id),
							gitService.getTags(remoteCwd, sshRemote.id),
						]);
						const gitRefsCacheTime = Date.now();

						updateSessionWith(actualSessionId, (s) =>
							s.isGitRepo ? s : { ...s, isGitRepo: true, gitBranches, gitTags, gitRefsCacheTime }
						);
					})();
				}
			}
		}
	);
}
