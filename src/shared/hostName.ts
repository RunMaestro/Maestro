/**
 * A computer's hostname as a person reads it. macOS adds `.local` to the name it reports, which
 * says nothing about which computer it is. Stored and compared values keep the raw name.
 */
export function displayHostName(hostname: string): string {
	return hostname.replace(/\.local$/i, '');
}
