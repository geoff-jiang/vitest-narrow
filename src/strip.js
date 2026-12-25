// The code a file compiled to, without the comments that Vite and Vitest add at its end, such as
// `//# sourceMappingURL=` and `//# vitestCache=`. The worker's copy has more of them than the main process's.
export const stripSourceMap = (code) => code.trimEnd().replace(/(?:\n+\/\/[#@] \w+=.*)+$/, '').trimEnd()
