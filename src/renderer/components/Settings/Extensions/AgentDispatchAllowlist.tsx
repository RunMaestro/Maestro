/**
 * Host-managed dispatch allow list (issue #1250).
 *
 * A plugin's `agents:dispatch` grant names EXACTLY which agents it may prompt.
 * That set used to be frozen in the signed manifest, so adding a new agent
 * forced a re-pack + re-sign of the plugin. This editor lets the USER - a
 * different principal from the plugin - widen or narrow that allow list from
 * Settings. On save the main process re-mints the grant's SCOPE into the sealed
 * ledger (`plugins:set-agent-allowlist`); the plugin is never involved and can
 * never reach this path. Only agents that currently exist are dispatchable, so
 * ids no longer present are surfaced and dropped on save.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Send } from 'lucide-react';
import type { Theme } from '../../../types';
import { parseAllowlistScope, type PermissionGrant } from '../../../../shared/plugins/permissions';
import type { PluginGrantsSnapshot } from '../../../../main/ipc/handlers/plugins';
import { useLiveSessions } from '../../../hooks/session/useLiveSessions';
import { notifyToast } from '../../../stores/notificationStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { captureException } from '../../../utils/sentry';
import { FilterInput } from '../../ui/FilterInput';
import { Checkbox } from '../../ui/Checkbox';

interface AgentDispatchAllowlistProps {
	theme: Theme;
	pluginId: string;
	/** The plugin's current agents:dispatch grant - its scope holds the allow list. */
	grant: PermissionGrant;
	/** Called with the refreshed snapshot after a successful re-mint. */
	onSaved: (snapshot: PluginGrantsSnapshot) => void;
}

/** Edit the exact agent IDs in a plugin grant using the host consent ledger.
 * Filtering changes only visibility; saving revalidates existing agents and
 * retains the separately granted unattended setting through the host handler.
 */
export function AgentDispatchAllowlist({
	theme,
	pluginId,
	grant,
	onSaved,
}: AgentDispatchAllowlistProps) {
	// Live agents only: a dormant Pianola (flag off) cannot be granted dispatch.
	const sessions = useLiveSessions();
	const sessionIds = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions]);
	// Agents that exist but are dormant. A grant one already holds is neither
	// shown nor stale: it is kept on save so it is still there when the feature
	// comes back on.
	const allSessions = useSessionStore((s) => s.sessions);
	const dormantIds = useMemo(
		() => new Set(allSessions.map((s) => s.id).filter((id) => !sessionIds.has(id))),
		[allSessions, sessionIds]
	);

	// The persisted allow list from the ledger grant. Recomputed only when the
	// scope changes (after a save, or when switching plugins).
	const currentMembers = useMemo(
		() => new Set(parseAllowlistScope(grant.scope) ?? []),
		[grant.scope]
	);

	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [saving, setSaving] = useState(false);
	const [query, setQuery] = useState('');
	const normalizedQuery = query.trim().toLowerCase();
	const visibleSessions = useMemo(
		() =>
			sessions.filter(
				(session) =>
					(session.name ?? '').toLowerCase().includes(normalizedQuery) ||
					session.id.toLowerCase().includes(normalizedQuery)
			),
		[sessions, normalizedQuery]
	);
	const visibleSessionIds = useMemo(
		() => new Set(visibleSessions.map((session) => session.id)),
		[visibleSessions]
	);

	// Seed the editable set from the persisted scope. Reset on pluginId too, so a
	// switch between plugins whose grants happen to share the same scope string
	// still re-seeds (belt-and-suspenders with the parent's per-plugin key). Does
	// NOT depend on the sessions list, so a live agent status change (a fresh
	// sessions array) never wipes an in-progress edit.
	useEffect(() => {
		setChecked(new Set(currentMembers));
	}, [currentMembers, pluginId]);
	useEffect(() => setQuery(''), [pluginId]);

	// Allowed ids that no longer match a live agent (a deleted agent, or a stale
	// manifest id): unenforceable, and dropped when the user saves.
	const staleChecked = useMemo(
		() => [...checked].filter((id) => !sessionIds.has(id) && !dormantIds.has(id)),
		[checked, sessionIds, dormantIds]
	);
	const liveCheckedCount = [...checked].filter((id) => sessionIds.has(id)).length;
	const hiddenCheckedCount = normalizedQuery
		? [...checked].filter((id) => sessionIds.has(id) && !visibleSessionIds.has(id)).length
		: 0;

	// A save is meaningful when the live selection diverges from the persisted
	// scope, OR there are stale ids to prune.
	const dirty =
		staleChecked.length > 0 ||
		checked.size !== currentMembers.size ||
		[...checked].some((id) => !currentMembers.has(id));

	const toggle = useCallback((id: string) => {
		setChecked((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);

	const save = useCallback(async () => {
		setSaving(true);
		try {
			// Send live ids plus dormant ones the scope already held; the host
			// applies the same rule, but keep the payload honest.
			const members = [...checked].filter(
				(id) => sessionIds.has(id) || (dormantIds.has(id) && currentMembers.has(id))
			);
			const snapshot = await window.maestro.plugins.setAgentAllowlist(pluginId, members);
			onSaved(snapshot);
			notifyToast({ color: 'green', title: 'Plugins', message: 'Updated dispatch allow list' });
		} catch (err) {
			// The IPC only rejects on host-side validation (InvalidAgentIds /
			// DispatchNotGranted / ...), which the editor's own gating makes
			// unreachable in normal use - so a failure here is unexpected. Report it
			// AND surface a toast (this is a user-initiated action, not a silent path).
			captureException(err, { tags: { pluginId }, extra: { operation: 'setAgentAllowlist' } });
			notifyToast({
				color: 'red',
				title: 'Plugins',
				message: `Could not update the dispatch allow list: ${String(err)}`,
			});
		} finally {
			setSaving(false);
		}
	}, [pluginId, checked, sessionIds, dormantIds, currentMembers, onSaved]);

	return (
		<div className="mt-5" data-testid="agent-dispatch-allowlist">
			<div
				className="text-xs font-bold uppercase opacity-70 mb-1"
				style={{ color: theme.colors.textMain }}
			>
				Dispatch allow list
			</div>
			<p className="text-xs-plus mb-2" style={{ color: theme.colors.textDim }}>
				Choose which agents this plugin may send prompts to. High risk: only allow agents you trust
				this plugin to drive. Changes apply immediately, with no re-signing.
			</p>
			<FilterInput
				theme={theme}
				ariaLabel="Search agents"
				placeholder="Search by name or ID"
				value={query}
				onChange={setQuery}
				width={320}
			/>

			{sessions.length === 0 ? (
				<div
					className="text-xs italic rounded-lg border p-3"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					No agents yet. Create an agent, then allow it here.
				</div>
			) : visibleSessions.length === 0 ? (
				<div
					className="text-xs italic rounded-lg border p-3 mt-2"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					data-testid="agent-dispatch-allowlist-no-results"
				>
					No agents match your search.
				</div>
			) : (
				<div
					className="flex flex-col gap-1 max-h-64 overflow-y-auto rounded-lg border p-1.5 mt-2"
					style={{ borderColor: theme.colors.border }}
				>
					{visibleSessions.map((session) => (
						<label
							key={session.id}
							data-testid="agent-dispatch-allowlist-row"
							data-agent-id={session.id}
							className="flex items-center gap-2 rounded px-2 py-1.5 cursor-pointer hover:bg-white/5"
						>
							<Checkbox
								theme={theme}
								data-testid="agent-dispatch-allowlist-checkbox"
								checked={checked.has(session.id)}
								onChange={() => toggle(session.id)}
							/>
							<div className="min-w-0 flex-1">
								<div className="text-xs truncate" style={{ color: theme.colors.textMain }}>
									{session.name || session.id}
								</div>
								<div
									className="text-2xs font-mono truncate"
									style={{ color: theme.colors.textDim }}
								>
									{session.id}
								</div>
							</div>
						</label>
					))}
				</div>
			)}

			{staleChecked.length > 0 && (
				<p
					className="text-2xs mt-1.5"
					data-testid="agent-dispatch-allowlist-stale"
					style={{ color: theme.colors.warning }}
				>
					{staleChecked.length} allowed target{staleChecked.length === 1 ? '' : 's'} no longer exist
					and will be removed when you save.
				</p>
			)}

			<div className="flex items-center gap-2 mt-2.5">
				<button
					type="button"
					data-testid="agent-dispatch-allowlist-save"
					disabled={!dirty || saving}
					onClick={() => void save()}
					className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
					style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
				>
					<Send className="w-3.5 h-3.5" /> Save allow list
				</button>
				<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
					{liveCheckedCount} of {sessions.length} agent{sessions.length === 1 ? '' : 's'} allowed
					{hiddenCheckedCount > 0 ? ` (${hiddenCheckedCount} hidden by search)` : ''}
				</span>
			</div>
		</div>
	);
}
