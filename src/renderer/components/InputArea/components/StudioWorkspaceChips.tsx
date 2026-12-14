import { memo } from 'react';
import { Folder } from 'lucide-react';
import type { Session, Theme } from '../../../types';
import { getBasename } from '../../../../shared/formatters';

interface StudioWorkspaceChipsProps {
	theme: Theme;
	session: Session;
}

/**
 * Studio's workspace context in the composer row: the folder the agent works
 * in, the way the reference apps name it beside their input. Read-only, with
 * the full path in its tooltip. Where the agent runs stays in the header (its
 * Local / remote badge), so it is not repeated here.
 */
export const StudioWorkspaceChips = memo(function StudioWorkspaceChips({
	theme,
	session,
}: StudioWorkspaceChipsProps) {
	const remote = !!session.sessionSshRemoteConfig?.enabled;
	const path = remote
		? session.remoteCwd || session.sessionSshRemoteConfig?.workingDirOverride || session.cwd
		: session.cwd;
	if (!path) return null;

	return (
		<span
			className="flex items-center gap-1 px-1.5 py-0.5 min-w-0 text-xs"
			data-studio-workspace
			title={path}
			style={{ color: theme.colors.textDim }}
		>
			<Folder className="w-3.5 h-3.5 shrink-0" />
			<span className="truncate">{getBasename(path)}</span>
		</span>
	);
});
