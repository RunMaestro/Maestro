// Peer-aware agent control & dispatch commands chunk (`dist/cli/maestro-cli-peer.cjs`).
// Houses the single bundled copy of `peer-resolver` (and `ws-client.ts`) so
// everyday commands in `maestro-cli-core.cjs` stay free of it while `list-agents --peer`,
// `host`, and `runners` reuse this one copy without duplicating it on disk.

export * as __peerResolver from '../../services/peer-resolver';

export { dispatch } from '../dispatch';
export { ask } from '../ask';
export * as queueCmd from '../queue';
export * as tabCmd from '../tab';
export * as subagentsCmd from '../subagents';
export { interrupt } from '../interrupt';
export { showAgent } from '../show-agent';
export { updateAgent } from '../update-agent';
export { removeAgent } from '../remove-agent';
