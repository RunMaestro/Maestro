import type { ReactNode } from 'react';
import { Folder, FolderOpen } from 'lucide-react';
import type { Theme } from '../../types';
import { useBracketTabCycle } from '../../hooks/utils/useBracketTabCycle';

/** Which agents a cross-agent browser shows: the active one, or all of them. */
export type AgentScope = 'current' | 'global';

const AGENT_SCOPES: readonly AgentScope[] = ['current', 'global'];

interface AgentScopeToggleProps {
	theme: Theme;
	scope: AgentScope;
	onScopeChange: (scope: AgentScope) => void;
	/** Rows belonging to the active agent. Shown beside its label when non-zero. */
	currentCount: number;
	/** Rows across every agent. */
	globalCount: number;
	/**
	 * Whether Cmd/Ctrl+Shift+[ / ] flips the scope (the app-wide prev/next-tab
	 * chord). Turn it off while a child surface owns the keyboard.
	 */
	cycleShortcutEnabled: boolean;
	/** A `<FilterInput width="100%">`. It takes the space left of `trailing`, and wraps with it to a second row on a phone. */
	filter?: ReactNode;
	/** Content pinned to the right end of the bar (a Select All control). */
	trailing?: ReactNode;
}

/**
 * The "Current Agent / All Agents" bar under the header of the Execution Queue
 * and the Draft Messages review: two pill buttons, with the scope also flipped
 * by Cmd/Ctrl+Shift+[ / ].
 */
export function AgentScopeToggle({
	theme,
	scope,
	onScopeChange,
	currentCount,
	globalCount,
	cycleShortcutEnabled,
	filter,
	trailing,
}: AgentScopeToggleProps) {
	useBracketTabCycle({
		enabled: cycleShortcutEnabled,
		values: AGENT_SCOPES,
		active: scope,
		onChange: onScopeChange,
	});

	const pill = (value: AgentScope) => {
		const active = scope === value;
		return {
			className: `px-3 py-1.5 rounded-md text-sm font-medium flex items-center gap-1.5 transition-colors ${
				active ? '' : 'opacity-60 hover:opacity-80'
			}`,
			style: {
				backgroundColor: active ? theme.colors.accent : 'transparent',
				color: active ? theme.colors.accentForeground : theme.colors.textMain,
			},
			'aria-pressed': active,
		};
	};

	return (
		<div
			className="px-4 py-2 border-b flex phone:flex-wrap items-center gap-2 whitespace-nowrap"
			style={{ borderColor: theme.colors.border }}
		>
			<button onClick={() => onScopeChange('current')} {...pill('current')}>
				<Folder className="w-3.5 h-3.5" />
				Current Agent
				{currentCount > 0 && <span className="ml-1 text-xs opacity-80">({currentCount})</span>}
			</button>
			<button onClick={() => onScopeChange('global')} {...pill('global')}>
				<FolderOpen className="w-3.5 h-3.5" />
				All Agents
				<span className="ml-1 text-xs opacity-80">({globalCount})</span>
			</button>
			{filter && <div className="flex-1 min-w-0 flex justify-end phone:basis-3/5">{filter}</div>}
			{trailing && <div className="ml-auto flex items-center">{trailing}</div>}
		</div>
	);
}
