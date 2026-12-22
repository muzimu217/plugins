// The package's OpenCode 1.x plugin, as OpenCode 1.x and magpie's host load
// them: its plugin function and nothing else (1.x refuses a main whose exports
// include anything but plugins). OpenCode 2.x loads opencode2.mjs, which runs
// this one. Mirrors magpie-community/plugins' packages/doubao-work layout.
export { default } from "./index.mjs"
