import { useState, useEffect } from 'react';
import { GitBranch, FolderOpen, Plus } from 'lucide-react';
import { Modal, ModalFooter, MODAL_BUTTON_BASE_CLASS } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { GhCliStatusBanner } from './shared/GhCliStatusBanner';
import { InlineAlert } from './shared/InlineAlert';
import type { Theme, Session, SessionWorktreeConfig } from '../types';
import { useGhCliStatus } from '../hooks/git/useGhCliStatus';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { getParentDir } from '../../shared/formatters';
import { isImeComposing } from '../utils/ime';
import { fileOpRemoteId, pathPickerRemoteId, pickDirectory } from '../services/pathPicker';

interface WorktreeConfigModalProps {
	isOpen: boolean;
	onClose: () => void;
	theme: Theme;
	session: Session;
	// Callbacks
	onSaveConfig: (config: SessionWorktreeConfig) => void;
	onCreateWorktree: (branchName: string, basePath: string) => void;
	onDisableConfig: () => void;
}

/**
 * Validates that a directory exists (works over SSH for remote sessions)
 */
async function validateDirectory(path: string, sshRemoteId?: string): Promise<boolean> {
	if (!path.trim()) return false;
	try {
		await window.maestro.fs.readDir(path, sshRemoteId);
		return true;
	} catch {
		return false;
	}
}

/**
 * WorktreeConfigModal - Modal for configuring worktrees on a parent session
 *
 * Features:
 * - Set worktree base directory
 * - Toggle file watching
 * - Create new worktree with branch name
 */
export function WorktreeConfigModal({
	isOpen,
	onClose,
	theme,
	session,
	onSaveConfig,
	onCreateWorktree,
	onDisableConfig,
}: WorktreeConfigModalProps) {
	// Form state - default base path to parent directory of the agent's cwd
	const [basePath, setBasePath] = useState(
		session.worktreeConfig?.basePath || getParentDir(session.cwd)
	);
	const [watchEnabled, setWatchEnabled] = useState(session.worktreeConfig?.watchEnabled ?? true);
	const [setupScript, setSetupScript] = useState(session.worktreeConfig?.setupScript ?? '');
	const [newBranchName, setNewBranchName] = useState('');
	const [isCreating, setIsCreating] = useState(false);
	const [isValidating, setIsValidating] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const canDisable = !!session.worktreeConfig?.basePath;

	// gh CLI status
	const ghCliStatus = useGhCliStatus({ enabled: isOpen });

	// Where the worktree directory lives (SSH and hosted alike). It only routes the reads and the
	// Browse; the modal looks the same in every mode. `pathPickerRemoteId()` ignores a remote id
	// left on an agent with SSH switched off (that agent is local), and is `null` for an SSH agent
	// whose remote is not resolved yet: Browse says so, and Save fails with that reason.
	const browseRemoteId = pathPickerRemoteId(session);

	// Load config on open
	useEffect(() => {
		if (isOpen) {
			setBasePath(session.worktreeConfig?.basePath || getParentDir(session.cwd));
			setWatchEnabled(session.worktreeConfig?.watchEnabled ?? true);
			setSetupScript(session.worktreeConfig?.setupScript ?? '');
			setNewBranchName('');
			setError(null);
		}
	}, [isOpen, session.worktreeConfig, session.cwd]);

	const handleBrowse = async () => {
		const result = await pickDirectory({
			sshRemoteId: browseRemoteId,
			title: 'Select Worktree Directory',
			startPath: basePath.trim() || getParentDir(session.cwd),
		});
		if (result) {
			setBasePath(result);
		}
	};

	const handleSave = async () => {
		if (!basePath.trim()) {
			setError('Please select a worktree directory');
			return;
		}

		// Validate directory exists (via SSH for remote sessions)
		setIsValidating(true);
		setError(null);
		try {
			const exists = await validateDirectory(basePath.trim(), fileOpRemoteId(browseRemoteId));
			if (!exists) {
				setError('Directory not found. Please select a valid directory.');
				return;
			}
			onSaveConfig({ basePath: basePath.trim(), watchEnabled, setupScript: setupScript.trim() });
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to validate directory');
		} finally {
			setIsValidating(false);
		}
	};

	const handleCreateWorktree = async () => {
		if (!basePath.trim()) {
			setError('Please select a worktree directory first');
			return;
		}
		if (!newBranchName.trim()) {
			setError('Please enter a branch name');
			return;
		}

		setIsCreating(true);
		setError(null);

		try {
			// Save config first to ensure it's persisted
			onSaveConfig({ basePath: basePath.trim(), watchEnabled, setupScript: setupScript.trim() });
			// Then create the worktree, passing the basePath
			await onCreateWorktree(newBranchName.trim(), basePath.trim());
			setNewBranchName('');
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to create worktree');
		} finally {
			setIsCreating(false);
		}
	};

	const handleDisable = () => {
		setBasePath('');
		setWatchEnabled(true);
		setSetupScript('');
		setNewBranchName('');
		setError(null);
		onDisableConfig();
		onClose();
	};

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title="Worktree Configuration"
			subtitle={session.name}
			headerIcon={<GitBranch className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			priority={MODAL_PRIORITIES.WORKTREE_CONFIG}
			onClose={onClose}
			resizeKey="worktree-config"
			defaultSize={{ width: 560, height: 620 }}
			minSize={{ width: 420, height: 360 }}
			zIndex={10000}
			closeOnBackdropClick
			layerOptions={{
				focusTrap: 'lenient',
				blocksLowerLayers: true,
				capturesFocus: true,
			}}
			contentClassName="p-4 space-y-4 overflow-y-auto flex-1 min-h-0 select-none"
			footer={
				<>
					<button
						type="button"
						onClick={handleDisable}
						disabled={!canDisable || isCreating || isValidating}
						className={`${MODAL_BUTTON_BASE_CLASS} font-medium border disabled:opacity-50 disabled:cursor-not-allowed hover:opacity-90`}
						style={{
							borderColor: theme.colors.error,
							color: theme.colors.error,
						}}
					>
						Disable
					</button>
					<ModalFooter
						theme={theme}
						onCancel={onClose}
						onConfirm={handleSave}
						confirmLabel={isValidating ? 'Validating...' : 'Save Configuration'}
						confirmDisabled={isValidating || isCreating}
					/>
				</>
			}
		>
			<GhCliStatusBanner theme={theme} status={ghCliStatus} mode="recommended" />

			{/* Worktree Base Directory */}
			<div>
				<label
					className="text-xs font-bold uppercase mb-1.5 block"
					style={{ color: theme.colors.textDim }}
				>
					Worktree Directory
				</label>
				<div className="flex gap-2">
					<input
						type="text"
						value={basePath}
						onChange={(e) => setBasePath(e.target.value)}
						placeholder="/path/to/worktrees"
						className="flex-1 px-3 py-2 rounded border bg-transparent outline-none text-sm"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					/>
					<button
						type="button"
						onClick={handleBrowse}
						className="px-3 py-2 rounded border transition-colors text-sm flex items-center gap-2 hover:bg-white/5"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						title="Browse for directory"
					>
						<FolderOpen className="w-4 h-4" />
						Browse
					</button>
				</div>
				<p className="text-2xs mt-1" style={{ color: theme.colors.textDim }}>
					Base directory where worktrees will be created
				</p>
			</div>

			{/* Watch Toggle */}
			<div className="flex items-center justify-between">
				<div>
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Watch for new worktrees
					</div>
					<p className="text-2xs" style={{ color: theme.colors.textDim }}>
						Auto-detect worktrees created outside Maestro
					</p>
				</div>
				<button
					type="button"
					onClick={() => setWatchEnabled(!watchEnabled)}
					className={`relative w-10 h-5 rounded-full transition-colors ${
						watchEnabled ? 'bg-green-500' : 'bg-gray-600 hover:bg-gray-500'
					}`}
				>
					<div
						className={`absolute left-0 top-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
							watchEnabled ? 'translate-x-5' : 'translate-x-0.5'
						}`}
					/>
				</button>
			</div>

			{/* Setup Script */}
			<div>
				<label
					htmlFor="worktree-setup-script"
					className="text-xs font-bold uppercase mb-1.5 block"
					style={{ color: theme.colors.textDim }}
				>
					Setup Script
				</label>
				<textarea
					id="worktree-setup-script"
					value={setupScript}
					onChange={(e) => setSetupScript(e.target.value)}
					rows={3}
					spellCheck={false}
					placeholder={'cp "$MAESTRO_MAIN_REPO_PATH/.env.local" . && ./setup.sh'}
					className="w-full px-3 py-2 rounded border bg-transparent outline-none text-xs font-mono resize-y"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				/>
				<p className="text-2xs mt-1" style={{ color: theme.colors.textDim }}>
					Runs in each newly created worktree. Available variables:{' '}
					<code>$MAESTRO_WORKTREE_PATH</code>, <code>$MAESTRO_WORKTREE_BRANCH</code>,{' '}
					<code>$MAESTRO_MAIN_REPO_PATH</code>, <code>$MAESTRO_BASE_BRANCH</code>. Leave blank to
					disable.
				</p>
			</div>

			{/* Divider */}
			<div className="border-t" style={{ borderColor: theme.colors.border }} />

			{/* Create New Worktree */}
			<div>
				<label
					className="text-xs font-bold uppercase mb-1.5 block"
					style={{ color: theme.colors.textDim }}
				>
					Create New Worktree
				</label>
				<div className="flex gap-2">
					<input
						type="text"
						value={newBranchName}
						onChange={(e) => setNewBranchName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' && newBranchName.trim() && !isImeComposing(e)) {
								handleCreateWorktree();
							}
						}}
						placeholder="feature-xyz"
						className="flex-1 px-3 py-2 rounded border bg-transparent outline-none text-sm"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						disabled={!basePath || isCreating}
					/>
					<button
						type="button"
						onClick={handleCreateWorktree}
						disabled={!basePath || !newBranchName.trim() || isCreating}
						className={`px-3 py-2 rounded text-sm font-medium flex items-center gap-2 transition-colors ${
							basePath && newBranchName.trim() && !isCreating
								? 'hover:opacity-90'
								: 'opacity-50 cursor-not-allowed'
						}`}
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						{isCreating ? <Spinner size={16} /> : <Plus className="w-4 h-4" />}
						Create
					</button>
				</div>
			</div>

			{/* Error message */}
			{error && (
				<InlineAlert theme={theme} tone="error">
					{error}
				</InlineAlert>
			)}
		</Modal>
	);
}

export default WorktreeConfigModal;
