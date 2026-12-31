import type { AITab, SnoozedTabEntry } from '../types';

/**
 * `entry` with `update` applied to every AI tab it holds: the tab of an `ai` snooze, each AI pane
 * of a group. The other kinds, and an entry whose tabs `update` returns as they are, come back as
 * the same object. Apart from `snoozeHelpers.ts` because that file imports `tabHelpers`, which
 * needs this one.
 */
export function mapSnoozedAiTabs(
	entry: SnoozedTabEntry,
	update: (tab: AITab) => AITab
): SnoozedTabEntry {
	if (entry.type === 'ai') {
		const tab = update(entry.tab);
		return tab === entry.tab ? entry : { ...entry, tab };
	}
	if (entry.type !== 'group') return entry;
	const members = entry.members.map((member) => {
		if (member.type !== 'ai') return member;
		const tab = update(member.tab);
		return tab === member.tab ? member : { ...member, tab };
	});
	return members.some((member, i) => member !== entry.members[i]) ? { ...entry, members } : entry;
}
