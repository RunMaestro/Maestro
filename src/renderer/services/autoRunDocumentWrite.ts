import { ipcErrorMessage } from '../../shared/serializeError';
import { notifyToast } from '../stores/notificationStore';
import { logger } from '../utils/logger';

/** Tell the user an Auto Run document was not written, and why. */
export function reportAutoRunSaveFailure(document: string, reason: string): void {
	notifyToast({
		color: 'red',
		title: `"${document}" was not saved`,
		message: reason,
		showWhenToastsOff: true,
	});
}

/**
 * Write an Auto Run document the user edited, and say why when it did not land.
 *
 * The main process reports a failed write as `{ success: false, error }` and does
 * not reject, so a bare `await writeDoc()` in a `try` counts it as saved.
 *
 * @param document The document's name, without the `.md`.
 * @returns Whether the text is on disk. On `false` the caller keeps its draft.
 */
export async function writeAutoRunDocument(
	folderPath: string,
	document: string,
	content: string,
	sshRemoteId?: string
): Promise<boolean> {
	let failure: unknown;
	try {
		const result = await window.maestro.autorun.writeDoc(
			folderPath,
			`${document}.md`,
			content,
			sshRemoteId
		);
		if (result.success) return true;
		failure = result.error;
	} catch (error) {
		failure = error;
	}
	logger.error(`Failed to save Auto Run document ${document}`, undefined, failure);
	reportAutoRunSaveFailure(document, ipcErrorMessage(failure, 'The file could not be written.'));
	return false;
}
