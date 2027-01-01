import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type {
	StationAttachmentPlacement,
	StationAttachmentRequest,
	StationAttachmentResult,
} from '../../shared/stationChatAttachments';
import { isPairedStationRemoteId } from '../../shared/executionTarget';
import { liftRemoteCwd } from '../../shared/maestro-lib/agents/lift-plan';
import { formatFileMention, scanMentionSpans } from '../../shared/mentionPatterns';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { errorText } from '../../shared/serializeError';
import { getLiveSessions, getSshRemoteById } from '../stores/getters';
import { uploadChatAttachmentRemote } from './remote-fs';

const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function stationAttachmentTarget(sessionId: string) {
	const session = getLiveSessions().find((candidate) => candidate.id === sessionId);
	const pointer = readLiftedTo(session?.liftedTo);
	const remoteId = pointer?.stationRemoteId ?? pointer?.hostRemoteId;
	if (!session || !remoteId || isPairedStationRemoteId(remoteId)) {
		throw new Error('Chat file uploads require an SSH-linked station.');
	}
	const remote = getSshRemoteById(remoteId);
	if (!remote?.enabled) throw new Error('The station SSH connection is disabled or missing.');
	return {
		remote,
		projectRoot: liftRemoteCwd(session),
		agentName: session.name,
	};
}

async function readAttachment(source: string): Promise<Buffer> {
	const file = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error('Only regular files can be attached.');
		if (stat.size > MAX_FILE_BYTES) throw new Error('The file exceeds the 25 MB upload limit.');

		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new Error('The file changed while it was being read.');
		return bytes.subarray(0, offset);
	} finally {
		await file.close();
	}
}

function canMentionPath(filePath: string): boolean {
	const mention = formatFileMention(filePath);
	const [span] = scanMentionSpans(mention);
	return !!span?.isFile && span.end === mention.length && span.body === filePath;
}

export async function uploadStationChatAttachments(
	request: StationAttachmentRequest,
	placement: StationAttachmentPlacement,
	target: ReturnType<typeof stationAttachmentTarget>
): Promise<StationAttachmentResult> {
	const { remote, projectRoot } = target;
	if (placement === 'project' && !projectRoot?.startsWith('/')) {
		throw new Error('The station agent has no absolute project folder.');
	}
	const result: StationAttachmentResult = { placement, paths: [], errors: [] };
	for (const source of request.files) {
		const name = path.basename(source);
		try {
			if (
				!path.isAbsolute(source) ||
				!name ||
				/[\\\u0000-\u001f]/.test(name) ||
				(name.includes('"') && name.includes("'"))
			) {
				throw new Error('This file name cannot be used in a chat reference.');
			}
			if (
				placement === 'project' &&
				!canMentionPath(`${projectRoot.replace(/\/+$/, '')}/${name}`)
			) {
				throw new Error('The project path cannot be inserted as a chat reference.');
			}
			const uploaded = await uploadChatAttachmentRemote(
				name,
				await readAttachment(source),
				placement === 'project' ? projectRoot : undefined,
				remote
			);
			if (!uploaded.success || !uploaded.data) throw new Error(uploaded.error || 'Upload failed.');
			if (!canMentionPath(uploaded.data)) {
				throw new Error(
					`The file was uploaded to ${uploaded.data}, but that path cannot be inserted as a chat reference.`
				);
			}
			result.paths.push(uploaded.data);
		} catch (error) {
			result.errors.push(`${name}: ${errorText(error)}`);
		}
	}
	return result;
}
