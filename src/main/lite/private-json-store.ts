import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSerializedJsonIsSafe, parseJsonWithBom } from '../../shared/jsonUtils';
import { atomicWriteFile } from '../utils/atomic-json-store';

export interface PrivateJsonStoreOptions {
	maxLength?: number;
	tooLargeMessage?: string;
	bom?: boolean;
	pretty?: boolean;
	durable?: boolean;
}

export interface PrivateJsonStore {
	readonly file: string;
	readJson(): Promise<unknown | undefined>;
	writeJson(value: unknown, shouldCancel?: () => boolean): Promise<void>;
}

/** Shared atomic, 0o600 private JSON persistence for Maestro Lite stores (Electron-free). */
export function createPrivateJsonStore(
	file: string,
	options: PrivateJsonStoreOptions = {}
): PrivateJsonStore {
	const {
		maxLength,
		tooLargeMessage = 'Saved file is invalid.',
		bom = false,
		pretty = false,
		durable = true,
	} = options;
	return {
		file,
		async readJson(): Promise<unknown | undefined> {
			let text: string;
			try {
				text = await readFile(file, 'utf8');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
				throw error;
			}
			if (maxLength !== undefined && text.length > maxLength) throw new Error(tooLargeMessage);
			return bom ? parseJsonWithBom<unknown>(text) : (JSON.parse(text) as unknown);
		},
		async writeJson(value: unknown, shouldCancel?: () => boolean): Promise<void> {
			if (shouldCancel?.()) return;
			const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
			assertSerializedJsonIsSafe(text, file);
			await mkdir(path.dirname(file), { recursive: true });
			if (shouldCancel?.()) return;
			await atomicWriteFile(file, text, { mode: 0o600, durable });
		},
	};
}

export interface SafeStorageLike {
	isEncryptionAvailable(): boolean;
	getSelectedStorageBackend(): string;
	encryptString(plainText: string): Buffer;
	decryptString(encrypted: Buffer): string;
}

export interface SafeStorageSeal {
	assertAvailable(): void;
	encryptJson(value: unknown): string;
	decryptJson<T>(encrypted: string): T;
}

/** Wrap Electron safeStorage with OS-encryption enforcement and JSON base64 sealing. */
export function createSafeStorageSeal(storage: SafeStorageLike): SafeStorageSeal {
	return {
		assertAvailable(): void {
			if (
				!storage.isEncryptionAvailable() ||
				(process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')
			) {
				throw new Error(
					'Unlock the operating-system credential store before pairing. Unencrypted storage is not allowed.'
				);
			}
		},
		encryptJson: (value: unknown) =>
			storage.encryptString(JSON.stringify(value)).toString('base64'),
		decryptJson: <T>(encrypted: string) =>
			JSON.parse(storage.decryptString(Buffer.from(encrypted, 'base64'))) as T,
	};
}
