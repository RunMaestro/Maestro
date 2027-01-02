import type { AgentRepository } from '../agents/repository';
import { logger } from '../host';
import type { AgentRecord } from '../store/records';
import { isTranscriptParked } from '../../parkedTranscript';
import type { SendingMessage } from '../translation/plain-text';
import type { TranslationSendHost } from '../translation/send';
import type { NativeTranslationService } from '../translation/service';
import type { TranslatableSession } from '../translation/session';
import type { ProcessRegistry } from './processes';

const LOG_CONTEXT = '[Translation]';

function toTranslatable(record: AgentRecord): TranslatableSession {
	return {
		...record,
		aiTabs: (record.aiTabs ?? []).map((tab) => ({
			...tab,
			agentSessionId: tab.agentSessionId ?? null,
		})),
	} as unknown as TranslatableSession;
}

/** What the shared send gate needs from a host with no desktop, for a turn and a consult alike. */
export function createRuntimeSendHost(options: {
	repository: AgentRepository;
	registry: Pick<ProcessRegistry, 'isBusy'>;
	translation: Pick<NativeTranslationService, 'run'>;
	agentId: string;
	tabId: string;
	sending?: SendingMessage;
}): TranslationSendHost {
	const { repository, registry, translation, agentId, tabId, sending } = options;
	return {
		sending,
		getSession: () => {
			const record = repository.getAgent(agentId);
			if (!record) throw new Error(`No agent ${agentId}.`);
			return toTranslatable(record);
		},
		translate: (request) => translation.run(request),
		update: async (change) => {
			const written = await repository.updateTranslation(
				agentId,
				(record) => change(toTranslatable(record)) as unknown as AgentRecord
			);
			if (!written.ok) throw new Error(written.error.message);
		},
		readTranscript: async (id) => {
			const tab = repository.getTab(agentId, id);
			if (!tab) throw new Error(`The tab ${id} no longer exists.`);
			if (isTranscriptParked(tab))
				throw new Error('The messages of this tab could not be read, so nothing was sent.');
			return tab.logs ?? [];
		},
		// The source turn is this tab's: another tab's turn never touches its transcript.
		isBusy: () => registry.isBusy(agentId, tabId),
		onNote: (note) => logger.info(`${note} (tab ${tabId})`, LOG_CONTEXT),
	};
}
