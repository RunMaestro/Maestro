/** One notice per file Pianola cannot read: which one, what stops working, and a way back. */

import { useCallback, useEffect, useState } from 'react';
import type { PianolaDamagedFile, PianolaFileId } from '../../../main/pianola/pianola-files';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../utils/runtimeContext';
import { ConfirmDialog, Notice, PnlButton } from './controls';
import { describeFailure } from './failure';

const FILES: Record<PianolaFileId, { what: string; effect: string; aside: string }> = {
	rules: {
		what: 'Your rules cannot be read',
		effect: 'No rule answers until this is fixed, so every question comes to you or to the judge.',
		aside: 'You start with no rules. Nothing is answered by a rule until you write one again.',
	},
	decisions: {
		what: 'The history cannot be read',
		effect:
			'Pianola answers nothing without it, because it could not tell what was already answered. Check your chats for questions.',
		aside:
			'You start with an empty history, and watching is paused so nothing is answered twice. Press Resume when you are ready. Questions from before are not picked up again.',
	},
	watching: {
		what: 'The list of watched agents cannot be read',
		effect: 'Nothing is watched until this is fixed.',
		aside: 'You start with no agents chosen, and pick them again.',
	},
	profiles: {
		what: 'Your decision profile cannot be read',
		effect: 'Nothing is judged from it, so questions no rule fits come to you.',
		aside: 'You start without a decision profile. Questions no rule fits come to you.',
	},
	suggestions: {
		what: 'The suggested rules cannot be read',
		effect: 'Your own rules still work. Only suggestions are missing.',
		aside: 'Suggestions start over. Your own rules are not touched.',
	},
	plans: {
		what: 'The task plans cannot be read',
		effect: 'No planned task starts until this is fixed. Watching still works.',
		aside: 'The plans in it are gone from Pianola until you bring the file back.',
	},
	programs: {
		what: 'The programs cannot be read',
		effect: 'No program runs until this is fixed. Watching still works.',
		aside: 'The programs in it are gone from Pianola until you bring the file back.',
	},
	asks: {
		what: 'The decisions your programs asked for cannot be read',
		effect: 'They are missing under Needs you. Watching still works.',
		aside: 'Those requests are gone from Pianola until you bring the file back.',
	},
};

/** Files that cannot be read right now. Asks again whenever `signal` changes. */
export function useDamagedFiles(signal: unknown): {
	files: PianolaDamagedFile[];
	check: () => Promise<void>;
} {
	const [files, setFiles] = useState<PianolaDamagedFile[]>([]);
	const check = useCallback(async () => {
		// A failed check adds nothing: the read that failed already says so.
		setFiles(await window.maestro.pianola.getDamagedFiles().catch(() => []));
	}, []);
	useEffect(() => {
		void check();
	}, [check, signal]);
	return { files, check };
}

export function DamagedFiles({
	theme,
	files,
	canRepair,
	onChanged,
}: {
	theme: Theme;
	files: readonly PianolaDamagedFile[];
	/** The host accepts repairs from this window. */
	canRepair: boolean;
	onChanged: () => void;
}) {
	const [repairing, setRepairing] = useState<PianolaDamagedFile | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [backup, setBackup] = useState<string | null>(null);
	const setAside = async (file: PianolaDamagedFile): Promise<void> => {
		setError(null);
		try {
			setBackup((await window.maestro.pianola.setAsideFile(file.id)).backup);
		} catch (cause) {
			setError(describeFailure('Nothing was changed', ipcErrorMessage(cause)).message);
		}
		onChanged();
	};
	if (files.length === 0 && !error && !backup) return null;
	return (
		<div className="mb-5">
			{files.map((file) => (
				<Notice
					key={file.id}
					tone="error"
					action={
						<div className="pnl-actions">
							{!isWebDesktop() && (
								<PnlButton onClick={() => void window.maestro.shell.showItemInFolder(file.path)}>
									Open folder
								</PnlButton>
							)}
							{file.canSetAside && canRepair && (
								<PnlButton onClick={() => setRepairing(file)}>Set it aside</PnlButton>
							)}
							<PnlButton kind="quiet" onClick={onChanged}>
								Try again
							</PnlButton>
						</div>
					}
				>
					<strong className="font-semibold">{FILES[file.id].what}.</strong> {FILES[file.id].effect}
					<div className="pnl-file">{file.path}</div>
					<details className="pnl-more">
						<summary>Details</summary>
						<code className="pnl-detail">{file.error}</code>
					</details>
				</Notice>
			))}
			{error && <Notice tone="error">{error}</Notice>}
			{backup && (
				<Notice
					tone="accent-color"
					action={
						<PnlButton kind="quiet" onClick={() => setBackup(null)}>
							Close
						</PnlButton>
					}
				>
					The damaged file is still in its folder, now called {backup}.
				</Notice>
			)}
			{repairing && (
				<ConfirmDialog
					theme={theme}
					title={`Set ${repairing.name} aside?`}
					confirm="Set it aside"
					onConfirm={() => void setAside(repairing)}
					onClose={() => setRepairing(null)}
				>
					{`The file is renamed and stays in its folder, so you can still repair it by hand. ${FILES[repairing.id].aside}`}
				</ConfirmDialog>
			)}
		</div>
	);
}
