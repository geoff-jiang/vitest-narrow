// What a source file's transformed JavaScript consists of, and what differs between two versions.
import { createHash } from 'node:crypto'
import { parseAst } from 'vitest/node'

export const sha = (data) => createHash('sha1').update(data).digest('base64')

export const stripSourceMap = (code) => code.replace(/^\/\/[#@] source(Mapping)?URL=.*$/gm, '').trimEnd()

const positions = new Set(['start', 'end', 'loc', 'range'])
const serialize = (node, blanked) =>
  JSON.stringify(node, (key, value) => {
    if (positions.has(key)) return undefined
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

/** Outermost named functions of `code`, and a hash of everything outside their bodies. */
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
      functions.push({ name: [...scope, found.name].join('.'), start: node.start, end: node.end, body: found.fn.body })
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
  return {
    skeleton: sha(serialize(program, new Set(functions.map((f) => f.body)))),
    functions,
  }
}

/** Names of the functions that contain an executed V8 range. Offsets are relative to the summarized code. */
export const executed = (functions, ranges) =>
  functions.filter((f) => ranges.some(([start, end]) => start >= f.start && end <= f.end)).map((f) => f.name)

/** The stored form of a summary. */
export const version = ({ skeleton, functions }) => ({
  skeleton,
  functions: functions.map((f) => [f.name, sha(serialize(f.body))]),
})

/** `{ changed: names }` when only bodies of uniquely named functions differ, else `{ fallback: why }`. */
export function compare(before, after) {
  if (before.skeleton !== after.skeleton) return { fallback: 'code outside function bodies changed' }
  const names = before.functions.map(([name]) => name)
  const changed = names.filter((_, i) => before.functions[i][1] !== after.functions[i][1])
  const duplicate = changed.find((name) => names.indexOf(name) !== names.lastIndexOf(name))
  return duplicate ? { fallback: `more than one function is named ${duplicate}` } : { changed }
}
