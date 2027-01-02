// Vendored from blacksmithgu/obsidian-dataview@0.5.68 (29b1ad87e1f2b964b4fa0c209f11d0622469bdb0).
// Upstream path: src/util/hash.ts. License: MIT, see ../LICENSE.
// Modified for Maestro: the function lives in src/shared/textFingerprint.ts, which code outside
// this engine uses too.
// cyrb53 (c) 2018 bryc (github.com/bryc). License: Public domain. Attribution appreciated.
// A fast and simple 64-bit (or 53-bit) string hash function with decent collision resistance.
// Largely inspired by MurmurHash2/3, but with a focus on speed/simplicity.
// See https://stackoverflow.com/questions/7616461/generate-a-hash-from-string-in-javascript/52171480#52171480
// https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js

export { cyrb53 } from '../../../textFingerprint';
