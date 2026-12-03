# Patches

## `@electron+rebuild++node-gyp+12.4.0.patch`

- **Why it exists:** `tar` 8.x removed legacy stream extraction (`tar.extract(opts)` without `input` or `file`). `node-gyp@12.4.0` (nested under `@electron/rebuild`) pipes the downloaded Electron headers stream into `tar.extract(...)` inside `stream/promises` `pipeline()`, which throws `TypeError: extract needs input or file` on `tar` 8. This patch applies the upstream fix from `nodejs/node-gyp#3396` (`(source) => tar.extract({ input: source, ... })`).
- **When to drop it:** Once `@electron/rebuild` pulls a `node-gyp` release that supports `tar` 8 (tracking `nodejs/node-gyp#3395` / `#3396`).
