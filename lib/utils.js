'use strict'

function defaultOnError (error) {
  throw error
}

function createDefaultArgsAdapter (pkey) {
  return function argsAdapter (partialResults) {
    return { [pkey + 's']: partialResults.map((r) => r[pkey]) }
  }
}

function isObject (obj) {
  return obj !== null && typeof obj === 'object'
}

// deep clone with support for function type
function objectDeepClone (object) {
  if (object === null || object === undefined) {
    return object
  }

  if (Array.isArray(object)) {
    const clone = []
    for (let i = 0; i < object.length; i++) {
      clone[i] = objectDeepClone(object[i])
    }
    return clone
  }

  if (typeof object === 'object') {
    const clone = {}
    const keys = Object.keys(object)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      clone[key] = objectDeepClone(object[key])
    }
    return clone
  }

  // TODO clone Map and Set too?
  return object
}

// copy values from src to to, recursively without overriding
function copyObjectByKeys (to, src) {
  const keys = Object.keys(src)
  for (let i = 0; i < keys.length; i++) {
    if (isObject(to[keys[i]]) && isObject(src[keys[i]])) {
      copyObjectByKeys(to[keys[i]], src[keys[i]])
    } else {
      to[keys[i]] ??= src[keys[i]]
    }
  }
}

function mergeMaps (m1, m2) {
  for (const [k, v] of m2) {
    m1.set(k, v)
  }
}

function pathJoin (...args) {
  let p = ''
  for (let i = 0; i < args.length; i++) {
    if (i > 0 && args[i] && p) {
      p += '.' + args[i]
    } else if (args[i]) {
      p = args[i]
    }
  }
  return p
}

// -- gql utilities

function unwrapFieldTypeName (field) {
  return field.type.name || unwrapFieldTypeName({ type: field.type.ofType })
}

// graphql 17 exposes variables as { sources, coerced }, while graphql 16 and
// graphql-jit expose a flat map. Check the source signature of the first declared
// variable, not just whether variables named 'sources' or 'coerced' exist.
function getCoercedVariableValues (info) {
  const variableValues = info?.variableValues
  const name = info?.operation?.variableDefinitions?.[0]?.variable.name.value
  const signature = variableValues?.sources?.[name]?.signature
  if (name !== undefined && signature?.name === name && typeof signature.type?.toJSON === 'function') {
    return variableValues.coerced
  }
  return variableValues
}

// an introspection type reference as SDL, for example `[Book!]!`
function printTypeRef (type) {
  if (type.kind === 'NON_NULL') { return `${printTypeRef(type.ofType)}!` }
  if (type.kind === 'LIST') { return `[${printTypeRef(type.ofType)}]` }
  return type.name
}

function schemaTypeName (types, subgraphName, entityName, fieldName) {
  const t = types[entityName][subgraphName].fields.get(fieldName).src.type
  const notNull = t.kind === 'NON_NULL' ? '!' : ''
  return (t.name || t.ofType.name) + notNull
}

module.exports = {
  defaultOnError,
  createDefaultArgsAdapter,
  isObject,
  objectDeepClone,
  copyObjectByKeys,
  mergeMaps,
  pathJoin,

  getCoercedVariableValues,
  unwrapFieldTypeName,
  printTypeRef,
  schemaTypeName
}
