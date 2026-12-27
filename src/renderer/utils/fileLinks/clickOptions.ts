/** What a clicked file link asks for beyond the path. Carried by every `onFileClick`. */
export interface FileLinkClickOptions {
	openInNewTab?: boolean;
	/** Slug of the heading to land on once the file is open (`[[Note#Heading]]`). */
	heading?: string;
}
