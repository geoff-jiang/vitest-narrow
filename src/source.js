// What a source file's transformed JavaScript consists of, and what differs between two versions.
import { createHash } from 'node:crypto'
import { parseAst } from 'vitest/node'

export { stripSourceMap } from './strip.js'

export const sha = (data) => createHash('sha1').update(data).digest('base64')

// The files that Vitest never reuses compiled code for, because they depend on which other files exist. Its own rule,
// from `hasGlobImport`; Vite turns the two templates into `import.meta.glob`.
export const hasGlob = (source) =>
  source.includes('import.meta.glob') || /\bimport\s*\(\s*`[^`]*\$\{|\bnew\s+URL\s*\(\s*`[^`]*\$\{/.test(source)

const positions = new Set(['start', 'end', 'loc', 'range'])
const serialize = (node, blanked) =>
  JSON.stringify(node, function (key, value) {
    if (positions.has(key)) return undefined
    // how a string or number is spelled; `value` alone cannot tell 1e999 from null
    if (key === 'raw' && (typeof this.value === 'string' || Number.isFinite(this.value))) return undefined
    if (blanked?.has(value)) return null
    return typeof value === 'bigint' ? `${value}n` : value
  })

const isFunction = (node) => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node?.type)

const keyName = ({ key, computed }) =>
  computed ? null : key.type === 'PrivateIdentifier' ? `#${key.name}` : (key.name ?? String(key.value))

// The name of a function that can be narrowed, or null.
function functionName(node) {
  if (node.type === 'FunctionDeclaration') return { name: node.id?.name ?? 'default', fn: node }
  if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isFunction(node.init)) {
    return { name: node.id.name, fn: node.init }
  }
  if ((node.type === 'MethodDefinition' || node.type === 'Property') && isFunction(node.value)) {
    const key = keyName(node)
    if (key === null) return null
    const kind = node.kind === 'get' || node.kind === 'set' ? `${node.kind} ` : ''
    return { name: `${node.static ? 'static ' : ''}${kind}${key}`, fn: node.value }
  }
  return null
}

// statements the transform writes for `import` and `export`
const MODULE_SYNTAX = /__vite_ssr_(import|exportName|exportAll)__/

/** Outermost named functions of `code`, and hashes of its imports and of everything outside their bodies. */
export function summarize(code) {
  const program = parseAst(code)
  const functions = []
  const visit = (node, scope) => {
    if (Array.isArray(node)) return node.forEach((child) => visit(child, scope))
    if (typeof node?.type !== 'string') return
    // class fields are never narrowed, even when they hold functions
    if (node.type === 'PropertyDefinition' || node.type === 'AccessorProperty') return
    const found = functionName(node)
    if (found) {
      functions.push({ name: [...scope, found.name].join('.'), start: node.start, end: node.end, fn: found.fn })
      return
    }
    const own =
      node.type === 'ClassDeclaration' || node.type === 'ClassExpression' || node.type === 'VariableDeclarator'
        ? node.id?.name
        : node.type === 'Property'
          ? keyName(node)
          : null
    const inner = own ? [...scope, own] : scope
    for (const child of Object.values(node)) if (child && typeof child === 'object') visit(child, inner)
  }
  visit(program, [])
  const bodies = new Set(functions.map((f) => f.fn.body))
  return {
    code,
    skeleton: sha(serialize(program, bodies)),
    imports: sha(program.body.map((s) => serialize(s, bodies)).filter((s) => MODULE_SYNTAX.test(s)).join()),
    functions,
  }
}

/** Names of the functions that contain an executed V8 range. Offsets are relative to the summarized code. */
export const executed = (functions, ranges) =>
  functions.filter((f) => ranges.some(([start, end]) => start >= f.start && end <= f.end)).map((f) => f.name)

/** The stored form of a summary: each function as `[name, body, signature]`. */
export const version = ({ code, skeleton, imports, functions }) => ({
  code: sha(code),
  skeleton,
  imports,
  functions: functions.map(({ name, fn }) => [name, sha(serialize(fn.body)), sha(serialize(fn, new Set([fn.body])))]),
})

/** `{ changed: names }` when only bodies of uniquely named functions differ, else `{ fallback: why }`. */
export function compare(before, after) {
  const names = before.functions.map(([name]) => name)
  const now = after.functions.map(([name]) => name)
  if (JSON.stringify(names) !== JSON.stringify(now)) {
    const only = (a, b, verb) => a.filter((name) => !b.includes(name)).map((name) => `${name} ${verb}`)
    const what = [...only(now, names, 'added'), ...only(names, now, 'removed')].join(', ')
    return { fallback: `functions added, removed, renamed or reordered${what && ` (${what})`}` }
  }
  if (before.imports !== after.imports) return { fallback: 'imports or exports changed' }
  const signature = names.find((_, i) => before.functions[i][2] !== after.functions[i][2])
  if (signature !== undefined) return { fallback: `parameters or signature of ${signature} changed` }
  if (before.skeleton !== after.skeleton) return { fallback: 'top-level code, class fields or decorators changed' }
  const changed = names.filter((_, i) => before.functions[i][1] !== after.functions[i][1])
  const duplicate = changed.find((name) => names.indexOf(name) !== names.lastIndexOf(name))
  return duplicate ? { fallback: `more than one function is named ${duplicate}` } : { changed }
}
