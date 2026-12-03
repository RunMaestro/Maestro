# Patches

## `@electron+rebuild++node-gyp+12.4.0.patch`

- **Why it exists:** `tar` 8.x removed legacy stream extraction (`tar.extract(opts)` without `input` or `file`). `node-gyp@12.4.0` (nested under `@electron/rebuild`) pipes the downloaded Electron headers stream into `tar.extract(...)` inside `stream/promises` `pipeline()`, which throws `TypeError: extract needs input or file` on `tar` 8. This patch applies the upstream fix from `nodejs/node-gyp#3396` (`(source) => tar.extract({ input: source, ... })`).
- **When to drop it:** Once `@electron/rebuild` pulls a `node-gyp` release that supports `tar` 8 (tracking `nodejs/node-gyp#3395` / `#3396`).

## `node-gyp+9.4.1.patch`

- **Why it exists:** `node_modules/.bin/node-gyp` resolves to the top-level `node-gyp@9.4.1` (pulled in by `electron-rebuild@3.2.9`), which is ahead of nested `node-gyp` copies on `npm`'s `PATH` when native packages (`better-sqlite3`, `node-pty`) fall back from prebuilds to `node-gyp rebuild`. Its `lib/install.js` has the same stream `tar.extract(...)` call inside `pipeline()`.
- **When to drop it:** Once `electron-rebuild@3.2.9` is removed or no top-level `node-gyp` `< 13` / pre-`tar`-8 copy remains in `node_modules`.
