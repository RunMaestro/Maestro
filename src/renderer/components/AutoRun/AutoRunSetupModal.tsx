import React, { useState, useRef, useEffect } from 'react';
import { withBridgeReadRecovery } from '../../../shared/bridgeError';
import { Folder, FileText, Play, CheckSquare } from 'lucide-react';
import type { Theme } from '../../types';
import { Modal, ModalFooter, FormInput } from '../ui';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	fileOpRemoteId,
	PairedStationRemoteError,
	pickDirectory,
	UnresolvedRemoteError,
} from '../../services/pathPicker';
import {
	isPairedStationRemoteId,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../../shared/executionTarget';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { isImeComposing } from '../../utils/ime';

interface AutoRunSetupModalProps {
	theme: Theme;
	onClose: () => void;
	onFolderSelected: (folderPath: string) => void;
	currentFolder?: string; // Current folder path (for changing existing folder)
	sessionName?: string; // Name of the agent session
	/**
	 * The agent's SSH remote (`pathPickerRemoteId()`), set for an SSH and a hosted agent alike.
	 * It only decides where the folder is read and browsed; the modal looks the same in every mode.
	 * `null` is an SSH agent whose remote is not resolved yet: Browse says so and the folder check
	 * fails with that reason, so nothing reads this machine's disk for it.
	 */
	sshRemoteId?: string | null;
}

export function AutoRunSetupModal({
	theme,
	onClose,
	onFolderSelected,
	currentFolder,
	sessionName,
	sshRemoteId,
}: AutoRunSetupModalProps) {
	const isPairedStation = isPairedStationRemoteId(sshRemoteId);
	const [selectedFolder, setSelectedFolder] = useState(currentFolder || '');
	const [pickCount, setPickCount] = useState(0);
	const [homeDir, setHomeDir] = useState<string>('');
	const [folderValidation, setFolderValidation] = useState<{
		checking: boolean;
		valid: boolean;
		docCount: number;
		error?: string;
	}>({ checking: false, valid: false, docCount: 0 });
	const continueButtonRef = useRef<HTMLButtonElement>(null);
	const focusContinueRef = useRef(false);

	// Fetch home directory on mount for tilde expansion. A remote folder keeps its `~`: the
	// remote's shell expands it (this machine's home is the wrong one there).
	useEffect(() => {
		if (sshRemoteId !== undefined) return;
		const controller = new AbortController();
		void withBridgeReadRecovery(() => window.maestro.fs.homeDir(), { signal: controller.signal })
			.then((dir) => {
				if (!controller.signal.aborted) setHomeDir(dir);
			})
			.catch(() => {
				// Best-effort tilde expansion; ignore if unavailable.
			});
		return () => controller.abort();
	}, [sshRemoteId]);

	// Expand tilde in path
	const expandTilde = (path: string): string => {
		if (!homeDir) return path;
		if (path === '~') return homeDir;
		if (path.startsWith('~/')) return homeDir + path.slice(1);
		return path;
	};

	// Validate folder and count markdown documents (debounced)
	useEffect(() => {
		if (isPairedStation) {
			setFolderValidation({
				checking: false,
				valid: false,
				docCount: 0,
				error: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
			});
			return;
		}

		if (!selectedFolder.trim()) {
			setFolderValidation({ checking: false, valid: false, docCount: 0 });
			return;
		}

		// If path starts with ~ but homeDir isn't loaded yet, wait
		if (selectedFolder.startsWith('~') && !homeDir && sshRemoteId === undefined) {
			setFolderValidation({ checking: true, valid: false, docCount: 0 });
			return;
		}

		// Debounce the validation
		let cancelled = false;
		setFolderValidation({ checking: true, valid: false, docCount: 0 });
		const timeoutId = setTimeout(async () => {
			try {
				// Expand tilde inline to avoid closure issues
				let expandedPath = selectedFolder.trim();
				if (homeDir) {
					if (expandedPath === '~') {
						expandedPath = homeDir;
					} else if (expandedPath.startsWith('~/')) {
						expandedPath = homeDir + expandedPath.slice(1);
					}
				}

				const result = await window.maestro.autorun.listDocs(
					expandedPath,
					fileOpRemoteId(sshRemoteId)
				);
				if (cancelled) return;

				if (result.success) {
					setFolderValidation({
						checking: false,
						valid: true,
						docCount: result.files?.length || 0,
					});
				} else {
					setFolderValidation({
						checking: false,
						valid: false,
						docCount: 0,
						error: 'Folder not found or not accessible',
					});
				}
			} catch (err) {
				if (cancelled) return;
				setFolderValidation({
					checking: false,
					valid: false,
					docCount: 0,
					error:
						err instanceof UnresolvedRemoteError || err instanceof PairedStationRemoteError
							? err.message
							: 'Failed to access folder',
				});
			}
		}, 300);

		return () => {
			cancelled = true;
			clearTimeout(timeoutId);
		};
	}, [selectedFolder, homeDir, sshRemoteId, isPairedStation, pickCount]);

	const handleSelectFolder = async () => {
		if (isPairedStation) return;
		// A folder still being validated must not take the focus from the open picker. Its
		// request waits, and comes back when the picker is canceled.
		const waiting = focusContinueRef.current;
		focusContinueRef.current = false;
		const folder = await pickDirectory({
			sshRemoteId,
			title: 'Select Auto Run Folder',
			startPath: selectedFolder.trim() || currentFolder,
		});
		if (folder) {
			// Focus continue button after folder picker selection (not on typing), once the
			// folder is validated: a disabled button cannot take focus. The same path is
			// validated again too, since the picker can create the folder.
			focusContinueRef.current = true;
			setSelectedFolder(folder);
			setPickCount((count) => count + 1);
		} else if (waiting) {
			const validated = continueButtonRef.current?.disabled === false;
			focusContinueRef.current = !validated;
			if (validated) continueButtonRef.current?.focus();
		}
	};

	const canContinue =
		Boolean(selectedFolder.trim()) &&
		!folderValidation.checking &&
		folderValidation.valid &&
		sshRemoteId !== null &&
		!isPairedStation;

	useEffect(() => {
		if (!canContinue || !focusContinueRef.current) return;
		focusContinueRef.current = false;
		continueButtonRef.current?.focus();
	}, [canContinue]);

	const handleContinue = () => {
		// An agent whose SSH remote is not resolved or targets a paired Zero-SSH station has no
		// local/SSH machine to read the folder from, so the folder is not committed.
		if (!canContinue) return;
		// Expand tilde before passing to callback
		const expandedPath = expandTilde(selectedFolder.trim());
		onFolderSelected(expandedPath);
		onClose();
	};

	// Handle custom keyboard shortcuts
	const handleKeyDown = (e: React.KeyboardEvent) => {
		// Handle Cmd+O for folder picker
		if ((e.key === 'o' || e.key === 'O') && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			e.stopPropagation();
			void handleSelectFolder();
			return;
		}
		// Handle Enter for continue when folder is validated. On a button (Browse, Close,
		// Cancel) Enter presses that button.
		if (e.key === 'Enter' && canContinue && !(e.target as Element).closest('button')) {
			if (isImeComposing(e)) {
				e.stopPropagation();
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			handleContinue();
			return;
		}
	};

	return (
		<Modal
			theme={theme}
			title="Change Auto Run Folder"
			priority={MODAL_PRIORITIES.AUTORUN_SETUP}
			onClose={onClose}
			onKeyDown={handleKeyDown}
			width={520}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={handleContinue}
					confirmLabel="Continue"
					confirmDisabled={!canContinue}
					confirmButtonRef={continueButtonRef}
				/>
			}
		>
			{/* Explanation */}
			<div className="space-y-4">
				<p className="text-sm leading-relaxed" style={{ color: theme.colors.textMain }}>
					Auto Run lets you manage and execute Markdown documents containing open tasks. Select a
					folder that contains your task documents. Each Maestro agent is assigned its own working
					folder.
				</p>

				{/* Feature list */}
				<div className="space-y-3">
					<div className="flex items-start gap-3">
						<FileText
							className="w-5 h-5 mt-0.5 flex-shrink-0"
							style={{ color: theme.colors.accent }}
						/>
						<div>
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Markdown Documents
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Each .md file in your folder becomes a runnable document
							</div>
						</div>
					</div>

					<div className="flex items-start gap-3">
						<CheckSquare
							className="w-5 h-5 mt-0.5 flex-shrink-0"
							style={{ color: theme.colors.accent }}
						/>
						<div>
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Checkbox Tasks
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Use markdown checkboxes (- [ ]) to define tasks that can be automated
							</div>
						</div>
					</div>

					<div className="flex items-start gap-3">
						<Play className="w-5 h-5 mt-0.5 flex-shrink-0" style={{ color: theme.colors.accent }} />
						<div>
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Batch Execution
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Run multiple documents in sequence with loop and reset options
							</div>
						</div>
					</div>
				</div>
			</div>

			{/* Folder Selection */}
			<div
				className="p-4 rounded-lg border mt-5"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain + '50' }}
			>
				<FormInput
					theme={theme}
					label="Auto Run Folder"
					value={selectedFolder}
					onChange={(value) => {
						focusContinueRef.current = false;
						setSelectedFolder(value);
					}}
					placeholder={
						sessionName ? `Select Auto Run folder for ${sessionName}` : 'Select Auto Run folder'
					}
					disabled={isPairedStation}
					monospace
					heightClass="p-2"
					addon={
						<button
							type="button"
							onClick={handleSelectFolder}
							disabled={isPairedStation}
							aria-label="Browse folders"
							className={`p-2 rounded border transition-colors ${isPairedStation ? 'opacity-50 cursor-not-allowed' : 'hover:bg-[var(--bg-hover-wash)]'}`}
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							title={`Browse folders (${formatShortcutKeys(['Meta', 'o'])})`}
						>
							<Folder className="w-5 h-5" />
						</button>
					}
				/>
				{(selectedFolder || isPairedStation) && (
					<div className="mt-2 text-xs">
						{isPairedStation ? (
							<span style={{ color: theme.colors.error }}>
								{PAIRED_STATION_LOCAL_OP_UNAVAILABLE}
							</span>
						) : folderValidation.checking ? (
							<span style={{ color: theme.colors.textDim }}>Checking folder...</span>
						) : folderValidation.valid ? (
							<span style={{ color: theme.colors.success }}>
								{folderValidation.docCount === 0
									? 'Folder found (no markdown documents yet)'
									: `Found ${folderValidation.docCount} markdown document${folderValidation.docCount === 1 ? '' : 's'}`}
							</span>
						) : folderValidation.error ? (
							<span style={{ color: theme.colors.error }}>{folderValidation.error}</span>
						) : null}
					</div>
				)}
			</div>
		</Modal>
	);
}
