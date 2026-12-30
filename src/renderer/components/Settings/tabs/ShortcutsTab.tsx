/**
 * ShortcutsTab - Keyboard shortcuts settings tab
 *
 * Displays configurable shortcuts with recording, filtering, and
 * grouping (General vs AI Tab). Self-sources shortcut settings
 * from useSettings().
 */

import React, { useState, useRef, useEffect } from 'react';
import { Keyboard, MessageSquare, X } from 'lucide-react';
import { useSettings } from '../../../hooks/settings/useSettings';
import { formatShortcutKeys } from '../../../utils/shortcutFormatter';
import { buildKeysFromEvent } from '../../../utils/shortcutRecorder';
import { shortcutKeysEqual, findReservedShortcutCombo } from '../../../../shared/shortcutKeys';
import { ShortcutFilterButton } from '../../ui/ShortcutFilterButton';
import { GhostIconButton } from '../../ui/GhostIconButton';
import { FIXED_SHORTCUTS } from '../../../constants/shortcuts';
import { availableShortcuts } from '../../../utils/encoreShortcuts';
import { SettingsSectionHeading } from '../SettingsSectionHeading';
import type { Theme, Shortcut } from '../../../types';
import { ShortcutKeys } from '../../ui/ShortcutKeys';

export interface ShortcutsTabProps {
	theme: Theme;
	hasNoAgents?: boolean;
	onRecordingChange?: (isRecording: boolean) => void;
}

export function ShortcutsTab({ theme, hasNoAgents, onRecordingChange }: ShortcutsTabProps) {
	const { shortcuts, setShortcuts, tabShortcuts, setTabShortcuts, encoreFeatures } = useSettings();

	const [recordingId, setRecordingId] = useState<string | null>(null);
	const [shortcutsFilter, setShortcutsFilter] = useState('');
	const [recordingFilterShortcut, setRecordingFilterShortcut] = useState(false);
	const [filterShortcutKeys, setFilterShortcutKeys] = useState<string[]>([]);
	const [showUnassignedOnly, setShowUnassignedOnly] = useState(false);
	const [conflictMessage, setConflictMessage] = useState<string | null>(null);
	const shortcutsFilterRef = useRef<HTMLInputElement>(null);

	// Notify parent of recording state changes (for escape handler coordination)
	useEffect(() => {
		onRecordingChange?.(!!recordingId || recordingFilterShortcut);
	}, [recordingId, recordingFilterShortcut, onRecordingChange]);

	// Auto-focus filter input on mount
	useEffect(() => {
		const timer = setTimeout(() => shortcutsFilterRef.current?.focus(), 50);
		return () => clearTimeout(timer);
	}, []);

	const saveKeys = (actionId: string, isTabShortcut: boolean, keys: string[]) => {
		if (isTabShortcut) {
			setTabShortcuts({
				...tabShortcuts,
				[actionId]: { ...tabShortcuts[actionId], keys },
			});
		} else {
			setShortcuts({
				...shortcuts,
				[actionId]: { ...shortcuts[actionId], keys },
			});
		}
	};

	// An empty key list is the stored form of "Unassigned". The load-time merge
	// only falls back to the default on a missing entry, so the clear sticks.
	const clearShortcut = (actionId: string, isTabShortcut: boolean) => {
		setConflictMessage(null);
		saveKeys(actionId, isTabShortcut, []);
		setRecordingId(null);
	};

	const handleRecord = (
		e: React.KeyboardEvent,
		actionId: string,
		isTabShortcut: boolean = false
	) => {
		e.preventDefault();
		e.stopPropagation();

		// Escape cancels recording without saving
		if (e.key === 'Escape') {
			setRecordingId(null);
			return;
		}

		// A bare Backspace or Delete clears the binding, as in the macOS keyboard
		// settings. Nobody can want either one bare as a global shortcut: it would
		// swallow deletion in every text field in the app.
		if (
			(e.key === 'Backspace' || e.key === 'Delete') &&
			!e.metaKey &&
			!e.ctrlKey &&
			!e.altKey &&
			!e.shiftKey
		) {
			clearShortcut(actionId, isTabShortcut);
			return;
		}

		const keys = buildKeysFromEvent(e);
		if (!keys) return;

		// Refuse a chord the OS owns inside a text field before checking Maestro's
		// own table. These never collide with another action, so the conflict
		// check below would wave them through, and the binding then shadows
		// select-to-end in every input in the app.
		const reserved = findReservedShortcutCombo(keys);
		if (reserved) {
			setConflictMessage(
				`${formatShortcutKeys(keys)} is reserved by the system - it ${reserved.reason} in a text field. Pick another combination.`
			);
			setRecordingId(null);
			return;
		}

		// Refuse a chord that is already spoken for. Scanning FIXED_SHORTCUTS too
		// is the part that is easy to miss: those cannot be rebound, so a
		// collision with one is unresolvable from this screen and silently
		// shadowing it would be the worst outcome of the three.
		//
		// Reject rather than auto-steal. Taking the chord would leave the other
		// action dead with no indication, and the user would find out weeks later
		// when a key they have used for months stops working.
		const conflict = [
			...Object.values(shortcuts),
			...Object.values(tabShortcuts),
			...Object.values(FIXED_SHORTCUTS),
		].find((sc) => sc.id !== actionId && shortcutKeysEqual(sc.keys, keys));

		if (conflict) {
			// Name the LABEL, not the id: the user picked this action from a list of
			// labels, and 'closeOtherTabs' is not what they read.
			setConflictMessage(
				`${formatShortcutKeys(keys)} is already used by "${conflict.label}". Pick another combination, or clear that one first.`
			);
			setRecordingId(null);
			return;
		}
		setConflictMessage(null);
		saveKeys(actionId, isTabShortcut, keys);
		setRecordingId(null);
	};

	// A switched-off Encore Feature's shortcut is not offered for rebinding. The
	// conflict check above still scans the full map, so its chord cannot be
	// handed to another action and collide when the feature comes back.
	const allShortcuts = [
		...Object.values(availableShortcuts(shortcuts, encoreFeatures)).map((sc) => ({
			...sc,
			isTabShortcut: false,
		})),
		...Object.values(availableShortcuts(tabShortcuts, encoreFeatures)).map((sc) => ({
			...sc,
			isTabShortcut: true,
		})),
	];
	const totalShortcuts = allShortcuts.length;
	const unassignedCount = allShortcuts.filter((sc) => !sc.keys?.length).length;
	const filteredShortcuts = allShortcuts.filter((sc) => {
		// The unassigned view is a mode, not another filter: someone asking "what
		// can I still bind?" wants the whole list of them, not the intersection
		// with whatever they last typed.
		if (showUnassignedOnly) return !sc.keys?.length;
		if (filterShortcutKeys.length > 0) {
			return shortcutKeysEqual(sc.keys, filterShortcutKeys);
		}
		return sc.label.toLowerCase().includes(shortcutsFilter.toLowerCase());
	});
	const filteredCount = filteredShortcuts.length;

	// Group shortcuts by category
	const generalShortcuts = filteredShortcuts.filter((sc) => !sc.isTabShortcut);
	const tabShortcutsFiltered = filteredShortcuts.filter((sc) => sc.isTabShortcut);

	const renderShortcutItem = (sc: Shortcut & { isTabShortcut: boolean }) => (
		<div
			key={sc.id}
			className="flex phone:flex-wrap items-center justify-between gap-2 p-3 rounded border"
			style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
		>
			<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
				{sc.label}
			</span>
			<div className="flex items-center gap-1 ml-auto">
				<button
					onClick={(e) => {
						setRecordingId(sc.id);
						e.currentTarget.focus();
					}}
					data-key-recorder={recordingId === sc.id || undefined}
					onKeyDownCapture={(e) => {
						if (recordingId === sc.id) {
							e.preventDefault();
							e.stopPropagation();
							handleRecord(e, sc.id, sc.isTabShortcut);
						}
					}}
					className={`px-3 py-1.5 rounded border text-xs font-mono whitespace-nowrap shrink-0 min-w-[80px] text-center transition-colors ${recordingId === sc.id ? 'ring-2' : ''}`}
					style={
						{
							borderColor: recordingId === sc.id ? theme.colors.accent : theme.colors.border,
							backgroundColor:
								recordingId === sc.id ? theme.colors.accentDim : theme.colors.bgActivity,
							color: recordingId === sc.id ? theme.colors.accent : theme.colors.textDim,
							opacity: recordingId !== sc.id && sc.keys.length === 0 ? 0.6 : 1,
							'--tw-ring-color': theme.colors.accent,
						} as React.CSSProperties
					}
				>
					{recordingId === sc.id ? (
						'Press keys...'
					) : sc.keys?.length ? (
						<ShortcutKeys theme={theme} keys={sc.keys} size="sm" />
					) : (
						// An action registered with no default chord (keys: []) formats to an
						// empty string, which renders as a blank button the user cannot tell
						// is clickable. Label it so it reads as "assign one here".
						'Not set'
					)}
				</button>
				{sc.keys?.length && recordingId !== sc.id ? (
					<GhostIconButton
						onClick={() => clearShortcut(sc.id, sc.isTabShortcut)}
						ariaLabel={`Clear ${sc.label} shortcut`}
						title="Clear shortcut"
						color={theme.colors.textDim}
					>
						<X className="w-3.5 h-3.5" />
					</GhostIconButton>
				) : (
					// Hold the slot so the key buttons stay in one column whether or
					// not a row has anything to clear.
					<span className="w-[22px]" aria-hidden />
				)}
			</div>
		</div>
	);

	return (
		<div data-setting-id="shortcuts-tab" className="flex flex-col" style={{ minHeight: '450px' }}>
			{hasNoAgents && (
				<p
					className="text-xs mb-3 px-2 py-1.5 rounded"
					style={{
						backgroundColor: theme.colors.accent + '20',
						color: theme.colors.accent,
					}}
				>
					Note: Most functionality is unavailable until you've created your first agent.
				</p>
			)}
			<div className="flex items-stretch gap-2 mb-3 phone:flex-wrap">
				<input
					ref={shortcutsFilterRef}
					type="text"
					value={shortcutsFilter}
					onChange={(e) => {
						setShortcutsFilter(e.target.value);
						setFilterShortcutKeys([]);
						setShowUnassignedOnly(false);
					}}
					placeholder="Filter shortcuts..."
					className="flex-1 min-w-0 phone:basis-full px-3 py-2 rounded border bg-transparent outline-none text-sm"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				/>
				<ShortcutFilterButton
					theme={theme}
					keys={filterShortcutKeys}
					onKeysChange={setFilterShortcutKeys}
					recording={recordingFilterShortcut}
					onRecordingChange={setRecordingFilterShortcut}
				/>
				{unassignedCount > 0 && (
					<button
						type="button"
						onClick={() => {
							setShowUnassignedOnly((v) => !v);
							setShortcutsFilter('');
							setFilterShortcutKeys([]);
						}}
						aria-pressed={showUnassignedOnly}
						title="Show only actions with no key assigned"
						className="text-xs px-2 phone:py-2 rounded font-medium whitespace-nowrap border"
						style={{
							backgroundColor: showUnassignedOnly
								? theme.colors.accentDim
								: theme.colors.bgActivity,
							borderColor: showUnassignedOnly ? theme.colors.accent : theme.colors.border,
							color: showUnassignedOnly ? theme.colors.accent : theme.colors.textDim,
						}}
					>
						Unassigned {unassignedCount}
					</button>
				)}
				<span
					className="text-xs px-2 rounded font-medium flex items-center"
					style={{
						backgroundColor: theme.colors.bgActivity,
						color: theme.colors.textDim,
					}}
				>
					{shortcutsFilter || filterShortcutKeys.length > 0 || showUnassignedOnly
						? `${filteredCount} / ${totalShortcuts}`
						: totalShortcuts}
				</span>
			</div>
			{conflictMessage && (
				<p
					role="alert"
					className="text-xs mb-3 px-2 py-1.5 rounded"
					style={{
						backgroundColor: `${theme.colors.error}20`,
						color: theme.colors.error,
					}}
				>
					{conflictMessage}
				</p>
			)}
			<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
				Not all shortcuts can be modified. Press{' '}
				<ShortcutKeys theme={theme} keys={['Meta', '/']} size="sm" /> from the main interface to
				view the full list of keyboard shortcuts.
			</p>
			<div className="space-y-5 flex-1 overflow-y-auto pr-2 scrollbar-thin">
				{/* General Shortcuts Section */}
				{generalShortcuts.length > 0 && (
					<div>
						<SettingsSectionHeading icon={Keyboard}>General</SettingsSectionHeading>
						<div className="space-y-2">{generalShortcuts.map(renderShortcutItem)}</div>
					</div>
				)}

				{/* AI Tab Shortcuts Section */}
				{tabShortcutsFiltered.length > 0 && (
					<div>
						<SettingsSectionHeading icon={MessageSquare}>AI Tab</SettingsSectionHeading>
						<div className="space-y-2">{tabShortcutsFiltered.map(renderShortcutItem)}</div>
					</div>
				)}
			</div>
		</div>
	);
}
