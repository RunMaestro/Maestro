import type { FastifyInstance } from 'fastify';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import { getSshRemoteById } from '../../stores';
import { readBinaryFileBlockRemoteAsBase64, statRemote } from '../../utils/remote-fs';
import { shellEscapeRemotePath } from '../../utils/shell-escape';
import { resolveSshPath } from '../../../shared/maestro-lib/launch/ssh-path';
import { buildSshOptionArgs } from '../../../shared/sshOptions';
import { expandTilde } from '../../../shared/pathUtils';
import type { SshRemoteConfig } from '../../../shared/types';

function buildRawSshDownloadArgs(config: SshRemoteConfig, remotePath: string): string[] {
	const args: string[] = [];
	if (config.privateKeyPath && config.privateKeyPath.trim()) {
		args.push('-i', expandTilde(config.privateKeyPath));
	}
	args.push(...buildSshOptionArgs(config.sshOptions, { forceTty: false }));
	if (!config.useSshConfig || config.port !== 22) {
		args.push('-p', config.port.toString());
	}
	args.push(config.username?.trim() ? `${config.username}@${config.host}` : config.host);
	args.push(`cat -- ${shellEscapeRemotePath(remotePath)}`);
	return args;
}

function createBlockFallbackStream(
	filePath: string,
	config: SshRemoteConfig,
	size: number
): Readable {
	return Readable.from(
		(async function* () {
			const blockSize = 1024 * 1024;
			for (let offset = 0; offset < size; offset += blockSize) {
				const block = await readBinaryFileBlockRemoteAsBase64(
					filePath,
					config,
					offset / blockSize,
					blockSize
				);
				if (!block.success || block.data === undefined)
					throw new Error(block.error || 'Host file read failed');
				const bytes = Buffer.from(block.data, 'base64');
				if (bytes.length !== Math.min(blockSize, size - offset))
					throw new Error('Host file changed during download');
				yield bytes;
			}
		})()
	);
}

/**
 * Stream a remote file via a single raw `ssh ... cat -- <path>` pipe instead of
 * spawning an SSH process and base64-encoding per 1 MiB block. Falls back to the
 * block reader if the SSH binary cannot be spawned.
 */
async function createSshDownloadStream(
	filePath: string,
	config: SshRemoteConfig,
	expectedSize: number
): Promise<Readable> {
	if (expectedSize === 0) {
		return Readable.from([]);
	}
	let sshPath: string;
	try {
		sshPath = await resolveSshPath();
	} catch {
		return createBlockFallbackStream(filePath, config, expectedSize);
	}
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(sshPath, buildRawSshDownloadArgs(config, filePath), {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch {
		return createBlockFallbackStream(filePath, config, expectedSize);
	}
	const out = new PassThrough();
	let bytesTransferred = 0;
	let stderr = '';
	let settled = false;

	const cleanupChild = () => {
		if (!child.killed && child.exitCode === null) {
			try {
				child.kill();
			} catch {
				// Process already exited.
			}
		}
	};

	child.stderr?.on('data', (chunk: Buffer) => {
		if (stderr.length < 1024) stderr += chunk.toString('utf8');
	});
	child.stdout?.on('data', (chunk: Buffer) => {
		bytesTransferred += chunk.length;
		if (bytesTransferred > expectedSize) {
			settled = true;
			cleanupChild();
			out.destroy(new Error('Host file changed during download'));
			return;
		}
		if (!out.write(chunk)) {
			child.stdout?.pause();
		}
	});
	out.on('drain', () => {
		child.stdout?.resume();
	});
	out.on('close', () => {
		if (!settled) cleanupChild();
	});
	child.on('error', (err) => {
		if (settled) return;
		settled = true;
		out.destroy(err);
	});
	child.on('close', (code) => {
		if (settled) return;
		settled = true;
		if (code !== 0) {
			out.destroy(new Error(stderr.trim() || `Host file read failed (exit ${code ?? 'unknown'})`));
			return;
		}
		if (bytesTransferred !== expectedSize) {
			out.destroy(new Error('Host file changed during download'));
			return;
		}
		out.end();
	});
	return out;
}

/** Owner-authorized, explicit download. Never resolves a client path or an HTTP target. */
export class FileRoutes {
	constructor(private readonly securityToken: string) {}

	registerRoutes(server: FastifyInstance): void {
		server.get(`/${this.securityToken}/api/files/download`, async (request, reply) => {
			const query = request.query as { path?: string; sshRemoteId?: string };
			if (
				typeof query.path !== 'string' ||
				query.path.includes('\0') ||
				(query.sshRemoteId ? !path.posix.isAbsolute(query.path) : !path.isAbsolute(query.path))
			) {
				return reply.code(400).send({ error: 'An absolute host file path is required' });
			}
			if (
				query.sshRemoteId !== undefined &&
				(typeof query.sshRemoteId !== 'string' || !query.sshRemoteId)
			) {
				return reply.code(400).send({ error: 'Invalid SSH remote' });
			}
			const filename = query.sshRemoteId
				? path.posix.basename(query.path)
				: path.basename(query.path);
			const headers = {
				'content-type': 'application/octet-stream',
				'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`)}`,
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff',
			};
			try {
				if (query.sshRemoteId) {
					const config = getSshRemoteById(query.sshRemoteId);
					if (!config) return reply.code(404).send({ error: 'SSH remote not found' });
					const stat = await statRemote(query.path, config);
					if (!stat.success || !stat.data)
						return reply.code(404).send({ error: stat.error || 'Host file not found' });
					if (stat.data.isDirectory)
						return reply.code(400).send({ error: 'Choose a file, not a directory' });
					const filePath = query.path;
					const size = stat.data.size;
					const stream = await createSshDownloadStream(filePath, config, size);
					request.raw.once('close', () => {
						if (!stream.destroyed) stream.destroy();
					});
					return reply.headers(headers).header('content-length', size).send(stream);
				}
				// Open first and stream the same descriptor: no whole-file allocation or stat/open race.
				const file = await fs.open(query.path, 'r');
				const stat = await file.stat();
				if (!stat.isFile()) {
					await file.close();
					return reply.code(400).send({ error: 'Choose a regular host file' });
				}
				return reply
					.headers(headers)
					.header('content-length', stat.size)
					.send(file.createReadStream());
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return reply
					.code(code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 500)
					.send({ error: error instanceof Error ? error.message : 'Host download failed' });
			}
		});
	}
}
