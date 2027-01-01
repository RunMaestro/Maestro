export type StationAttachmentPlacement = 'temporary' | 'project';

export const MAX_STATION_ATTACHMENTS = 10;
export const STATION_FILE_TRANSFER_TIMEOUT_MS = 120_000;
// Transfers are sequential. Leave room for admission, reading and the renderer reply.
export const STATION_ATTACHMENT_TIMEOUT_MS =
	MAX_STATION_ATTACHMENTS * STATION_FILE_TRANSFER_TIMEOUT_MS + 60_000;

export interface StationAttachmentRequest {
	sessionId: string;
	tabId: string;
	files: string[];
	placement?: StationAttachmentPlacement;
}

export interface StationAttachmentResult {
	placement?: StationAttachmentPlacement;
	paths: string[];
	errors: string[];
}

export function parseStationAttachmentRequest(raw: unknown): StationAttachmentRequest {
	const request = raw as Partial<StationAttachmentRequest> | null;
	if (
		!request ||
		typeof request.sessionId !== 'string' ||
		!request.sessionId ||
		typeof request.tabId !== 'string' ||
		!request.tabId ||
		!Array.isArray(request.files) ||
		request.files.length === 0 ||
		request.files.length > MAX_STATION_ATTACHMENTS ||
		request.files.some((file) => typeof file !== 'string' || !file || file.includes('\0')) ||
		(request.placement !== undefined &&
			request.placement !== 'temporary' &&
			request.placement !== 'project')
	) {
		throw new Error(`Select an agent tab and between 1 and ${MAX_STATION_ATTACHMENTS} files.`);
	}
	return {
		sessionId: request.sessionId,
		tabId: request.tabId,
		files: [...new Set(request.files)],
		placement: request.placement,
	};
}
