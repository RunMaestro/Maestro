/**
 * HTTPS for the web interface: an extra listener beside the HTTP one, with a
 * certificate this machine signs itself. Some clients refuse to connect over
 * plain HTTP, and a self-signed certificate is enough for them.
 *
 * Shared because main serves it, the Remote Control modal switches it, and
 * `maestro-cli live https` does both from a script.
 */

export const DEFAULT_WEB_HTTPS_PORT = 8443;

/** The saved choice. Kept on this machine only, like the other Remote Control settings. */
export interface WebHttpsConfig {
	enabled: boolean;
	port: number;
}

/** A change to the saved choice; what is left out stays as it is. */
export type WebHttpsChange = Partial<WebHttpsConfig>;

export interface WebHttpsStatus extends WebHttpsConfig {
	/** The tokenized HTTPS URL while the listener is up, else null. */
	url: string | null;
	/** SHA-256 fingerprint of the certificate being served, to compare on the other device. */
	fingerprint: string | null;
	/** Where the certificate (never its key) is on this machine. */
	certificatePath: string | null;
	/** Why the listener is not up although HTTPS is on. */
	error?: string;
}

/** Path under the token where a device can download the certificate to trust it. */
export const WEB_HTTPS_CERTIFICATE_ROUTE = 'maestro.crt';

/** A port the server can bind: a whole number from 1 to 65535. */
export function isBindablePort(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Read a stored or received value; anything malformed is "off, on the default port". */
export function readWebHttpsConfig(raw: unknown): WebHttpsConfig {
	const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<WebHttpsConfig>;
	return {
		enabled: value.enabled === true,
		port: isBindablePort(value.port) ? value.port : DEFAULT_WEB_HTTPS_PORT,
	};
}

/** The same address over HTTPS: only the scheme and the port differ. */
export function toHttpsUrl(httpUrl: string, port: number): string {
	const url = new URL(httpUrl);
	url.protocol = 'https:';
	url.port = String(port);
	return url.toString();
}

/** The address a device downloads the certificate from. */
export function httpsCertificateUrl(httpsUrl: string): string {
	return `${httpsUrl.replace(/\/$/, '')}/${WEB_HTTPS_CERTIFICATE_ROUTE}`;
}
