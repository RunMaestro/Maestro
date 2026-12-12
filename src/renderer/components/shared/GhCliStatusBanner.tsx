import type { Theme, GhCliStatus } from '../../types';
import { openUrl } from '../../utils/openUrl';
import { Spinner } from '../ui/Spinner';
import { InlineAlert } from './InlineAlert';

export interface GhCliStatusBannerProps {
	theme: Theme;
	status: GhCliStatus | null;
	/**
	 * `'required'` shows a checking spinner while loading, a "not installed"
	 * warning, and a "not authenticated" warning. `'recommended'` only shows
	 * an advisory banner when `gh` is not installed.
	 */
	mode: 'required' | 'recommended';
}

/**
 * Displays GitHub CLI availability/authentication guidance for git modals.
 */
export function GhCliStatusBanner({ theme, status, mode }: GhCliStatusBannerProps) {
	if (status === null) {
		if (mode !== 'required') return null;
		return (
			<div className="flex items-center gap-2 text-sm" style={{ color: theme.colors.textDim }}>
				<Spinner size={16} />
				Checking GitHub CLI...
			</div>
		);
	}

	if (!status.installed) {
		return (
			<InlineAlert
				theme={theme}
				tone="warning"
				title={mode === 'required' ? 'GitHub CLI not installed' : 'GitHub CLI recommended'}
			>
				Install{' '}
				<button
					type="button"
					className="underline hover:opacity-80"
					style={{ color: theme.colors.accent }}
					onClick={() => openUrl('https://cli.github.com')}
				>
					GitHub CLI
				</button>{' '}
				{mode === 'required' ? 'to create pull requests.' : 'for best worktree support.'}
			</InlineAlert>
		);
	}

	if (mode === 'required' && !status.authenticated) {
		return (
			<InlineAlert theme={theme} tone="warning" title="GitHub CLI not authenticated">
				Run{' '}
				<code className="px-1 py-0.5 rounded" style={{ backgroundColor: theme.colors.bgActivity }}>
					gh auth login
				</code>{' '}
				in this agent's terminal to authenticate.
			</InlineAlert>
		);
	}

	return null;
}

export default GhCliStatusBanner;
