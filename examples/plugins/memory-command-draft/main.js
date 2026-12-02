/** @import { MaestroSdk } from '@maestro/plugin-sdk' */
/* global module */
module.exports = {
	/** @param {MaestroSdk} maestro The brokered host SDK. */
	activate(maestro) {
		maestro.commands.register('generate', async (args) => {
			try {
				if (!args || typeof args.requestId !== 'string' || Object.keys(args).length !== 1)
					throw new Error('MemoryCommandInvalid');
				const { generatorAgentId } = await maestro.memory.getSelectedSnapshot(args.requestId);
				const result = await maestro.agents.send(
					generatorAgentId,
					'Draft a reusable slash command from the selected memory.',
					{ mode: 'draft', requestId: args.requestId }
				);
				if (!result.success || typeof result.response !== 'string')
					throw new Error('MemoryCommandFailed');
				// agents.send already parsed and validated the closed envelope in the host.
				const { draft } = JSON.parse(result.response);
				await maestro.commands.openDraft(args.requestId, draft);
				return { accepted: true };
			} catch {
				// The host terminalizes this request; never log or propagate provider/source text.
				throw new Error('MemoryCommandFailed');
			}
		});
	},
};
