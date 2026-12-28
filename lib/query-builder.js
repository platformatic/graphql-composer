'use strict'

const { print, visit } = require('graphql')
const { traverseResult } = require('./result')
const { getCoercedVariableValues, printTypeRef } = require('./utils')

/**
 * A QueryNode is a node on the query-tree resolution
 * @typedef {Object} QueryNode
 * @property {String} subgraphName
 */

/**
 * @returns {QueryNode}
 */
function createQueryNode ({ subgraphName, path, field, fieldId, queryFieldNode, parent, root, query, deferred }) {
  if (deferred) {
    return { deferred }
  }

  return {
    subgraphName,
    path,
    field,
    fieldId,
    queryFieldNode,
    parent,
    root,
    query,
    result: undefined,
    keys: []
  }
}

function createQuery ({ operation = '', resolver, selection, args }) {
  return { operation, resolver, selection, args }
}

/**
 * @param {QueryNode} queryNode
 */
function createDeferredQuery ({ queryNode, resolverPath, fieldPath }) {
  return {
    subgraphName: undefined,
    queryNode,
    resolverPath,
    fieldPath,
    entity: undefined,
    keys: undefined,
    fields: []
  }
}

function addDeferredQueryField (query, fieldName, queryFieldNode) {
  query.fields.push({ fieldName, queryFieldNode })
}

/**
 * uniforms any result to an array, filters null row
 * @returns array
 */
function toArgsAdapterInput (result, path) {
  if (!result) { return [] }

  let r = Array.isArray(result) ? result.filter(r => !!r) : [result]

  if (!path) {
    return r.flat()
  }

  // TODO use a specific fn instead of traverseResult to speed up
  // TODO write unit tests
  let i = 0
  let start
  // path can start in the middel of result
  while (i < path.length - 1) {
    const t = traverseResult(r, path[i])
    if (t) {
      if (!start) { start = true }
      r = t
    } else {
      if (start) { break }
    }
    i++
  }

  return r.flat(Infinity)
}

/**
 * @param {Object} query
 * @param {Object} parentResult
 * @param {Object} info resolve info of the client's operation, the source of its variables
 * @param {Object} resolverSchema the resolver as its subgraph declares it: `args`, the argument
 * definitions of its field, and `getInputFields`, the fields of an input type by name
 */
function buildQuery (query, parentResult, info, resolverSchema) {
  const variableNames = new Set()
  const { selection, keys } = buildQuerySelection(query.selection, variableNames)
  let args
  let adapterArgs

  if (query.resolver?.argsAdapter) {
    // TODO try-catch, logs and so on

    // TODO filter duplicates in toArgsAdapterInput
    let r = toArgsAdapterInput(parentResult.data, parentResult.path)

    if (query.resolver.partialResults) {
      r = query.resolver.partialResults(r)
    }

    adapterArgs = runArgsAdapter(query.resolver.argsAdapter, r, query.resolver.name)
  } else {
    args = buildClientArgs(query.args, variableNames)
  }

  const { definitions, variables } = buildVariables(variableNames, info)

  if (adapterArgs) {
    // after buildVariables, so the names of the client's variables are all known
    args = buildAdapterArgs(adapterArgs, resolverSchema, variableNames, definitions, variables)
  }

  const declarations = definitions.length > 0 ? `(${definitions.join(', ')})` : ''

  return {
    query: `${query.operation}${declarations} { ${query.resolver.name}${args} ${selection} }`,
    variables: definitions.length > 0 ? variables : undefined,
    fieldName: query.resolver.name,
    keys
  }
}

// declare and send the variables of the client's operation that the subgraph query uses
function buildVariables (variableNames, info) {
  const definitions = []
  const variables = {}

  if (variableNames.size === 0) {
    return { definitions, variables }
  }

  const values = getCoercedVariableValues(info)

  for (const { variable, type, defaultValue } of info.operation.variableDefinitions) {
    const name = variable.name.value
    if (!variableNames.has(name)) { continue }

    // the default is kept: it allows a nullable variable where the subgraph expects a non-null value
    const suffix = defaultValue ? ` = ${print(defaultValue)}` : ''
    definitions.push(`$${name}: ${print(type)}${suffix}`)

    // a variable the client does not send stays unsent, which is not the same as null
    if (Object.hasOwn(values, name)) {
      variables[name] = values[name]
    }
  }

  return { definitions, variables }
}

// the args of an argsAdapter are sent as variables, declared as the subgraph declares them, so a
// null and an object with any keys reach it. An argument the subgraph does not declare has no type
// to declare a variable with: it is printed as a literal
function buildAdapterArgs (adapterArgs, resolverSchema, variableNames, definitions, variables) {
  const args = []

  for (const [name, value] of Object.entries(adapterArgs)) {
    if (value === undefined) { continue }

    const type = resolverSchema?.args?.find(arg => arg.name === name)?.type
    if (!type) {
      const literal = buildPlainQueryArgs(value)
      if (literal !== '') { args.push(`${name}: ${literal}`) }
      continue
    }

    // a null the type does not allow is left out
    if (value === null && type.kind === 'NON_NULL') { continue }

    let variableName = `_composer_${name}`
    while (variableNames.has(variableName)) { variableName = `_${variableName}` }

    definitions.push(`$${variableName}: ${printTypeRef(type)}`)
    variables[variableName] = fitToType(value, type, resolverSchema.getInputFields)
    args.push(`${name}: $${variableName}`)
  }

  return args.length > 0 ? `(${args.join(', ')})` : ''
}

// leave out the nulls a type does not allow, as of a parent without a foreign key in a `[ID!]!`
function fitToType (value, type, getInputFields) {
  if (value === null) { return value }
  if (type.kind === 'NON_NULL') { return fitToType(value, type.ofType, getInputFields) }

  if (type.kind === 'LIST') {
    // a single value is a list of one, by input coercion
    if (!Array.isArray(value)) { return fitToType(value, type.ofType, getInputFields) }

    const nonNull = type.ofType.kind === 'NON_NULL'
    return value
      .filter(item => item !== undefined && !(nonNull && item === null))
      .map(item => fitToType(item, type.ofType, getInputFields))
  }

  if (type.kind !== 'INPUT_OBJECT') { return value }

  const inputFields = getInputFields(type.name) ?? []
  const object = {}
  for (const [key, item] of Object.entries(value)) {
    const fieldType = inputFields.find(field => field.name === key)?.type
    if (item === null && fieldType?.kind === 'NON_NULL') { continue }
    object[key] = fieldType ? fitToType(item, fieldType, getInputFields) : item
  }
  return object
}

// get keys to reuse on merge results
function buildQuerySelection (selection, variableNames, wrap = true, fragment = undefined) {
  if (!(selection && selection.length > 0)) {
    return { selection: '', keys: [] }
  }

  const fields = new Set()
  const keys = new Map()
  for (let i = 0; i < selection.length; i++) {
    if (selection[i].field) {
      fields.add(selection[i].field + buildClientArgs(selection[i].args, variableNames))
    } else if (selection[i].key) {
      // these keys are from selection[i].deferreds
      const k = selection[i].key
      const keyField = k.pkey || k.fkey || k.many

      if (!keyField) { continue }
      fields.add(toQuerySelection(keyField))
      keys.set('key' + keyId(k), k)
    } else if (selection[i].selection) {
      fields.add(buildQuerySelection(selection[i].selection, variableNames, selection[i].wrap, selection[i].fragment).selection)
    } else if (selection[i].nested) {
      for (const nested of selection[i].nested.values()) {
        const s = buildSubQuery(nested.query, variableNames)
        fields.add(`${selection[i].parentField} ${s.subquery}`)
        for (const i of Object.keys(s.keys)) {
          const k = s.keys[i]
          keys.set(k.resolverPath + keyId(k), k)
        }
      }
    } else if (selection[i].deferreds) {
      // add parent keys for deferred queries, needed to merge results
      for (const deferred of selection[i].deferreds.values()) {
        // src parent type
        // from nested: parent type
        const parentTypeName = selection[i].typeName
        const dkeys = deferredKeys(deferred.keys, parentTypeName, selection[i].parentFieldName)
        for (const dk of dkeys) {
          fields.add(dk)
        }
        for (const i of Object.keys(deferred.keys)) {
          const k = deferred.keys[i]
          const p = deferred.resolverPath + keyId(k)
          if (keys.has(p)) { continue }

          // TODO better code, these keys will be used in composer/mergeResults/parentKey
          if (k.parent) {
            keys.set(p, {
              fkey: k.parent.fkey,
              many: k.parent.many,
              typeName: k.entity,
              parent: k.parent,

              resolverPath: deferred.resolverPath,
              fieldPath: deferred.fieldPath
            })
          } else {
            keys.set(p, {
              ...k,

              resolverPath: deferred.resolverPath,
              fieldPath: deferred.fieldPath
            })
          }
        }
      }
    }
  }

  const qselection = wrap ? `${fragment ? `... on ${fragment} ` : ''}{ ${Array.from(fields).join(' ')} }` : Array.from(fields).join(' ')
  return { selection: qselection, keys: Array.from(keys.values()) }
}

function buildSubQuery (query, variableNames) {
  const s = buildQuerySelection(query.selection, variableNames)
  return {
    subquery: `${buildClientArgs(query.args, variableNames)} ${s.selection}`,
    keys: s.keys
  }
}

function keyId (k) {
  if (k.pkey) { return `#pkey.${k.pkey}` }
  if (k.parent) {
    if (k.parent.fkey) { return `#p.fkey.${k.parent.fkey.field}` }
    if (k.parent.many) { return `#p.many.${k.parent.many.fkey}` }
  }

  if (k.fkey) { return `#fkey.${k.fkey}` }
  if (k.many) { return `#many.${k.many}` }
}

// TODO unit test
function deferredKeys (keys, typeName, fieldName) {
  return keys.map(k => {
    if (k.parent) {
      if (k.parent.fkey) {
        if ((k.parent.fkey.as && typeName === k.parent.typeName)) {
          return toQuerySelection(k.parent.fkey.field)
        } else if (!k.parent.entity && typeName === k.parent.typeName) {
          return toQuerySelection(k.parent.fkey.field || k.parent.fkey.pkey)
        }
      }

      return ''
    }

    if (k.pkey) {
      return toQuerySelection(k.pkey)
    }

    return ''
  })
}

// the arguments of the client, printed as they are written in its operation: a variable stays a
// variable, so its value is never part of the query text
function buildClientArgs (argumentNodes, variableNames) {
  if (!argumentNodes || argumentNodes.length === 0) { return '' }

  const args = argumentNodes.map(node => {
    visit(node, { Variable: ({ name }) => { variableNames.add(name.value) } })
    return print(node)
  })

  return `(${args.join(', ')})`
}

// a literal of a value built from the results of the parent queries
// TODO filter same values
function buildPlainQueryArgs (v) {
  if (v === undefined || v === null) { return '' }

  if (Array.isArray(v)) {
    const args = []
    for (let i = 0; i < v.length; i++) {
      const arg = buildPlainQueryArgs(v[i])
      if (arg === '') { continue }
      args.push(arg)
    }
    return `[${args.join(', ')}]`
  }

  if (typeof v === 'object') {
    const keys = Object.keys(v)
    const args = []
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      const value = buildPlainQueryArgs(v[key])
      if (value === '') { continue }
      args.push(`${key}: ${value}`)
    }

    return `{ ${args.join(', ')} }`
  }

  // TODO test: quotes
  return typeof v === 'string' ? JSON.stringify(v) : v.toString()
}

// TODO faster code
function toQuerySelection (key) {
  return key.split('.').reduce((q, f, i) => {
    return q + (i > 0 ? `{${f}}` : f)
  }, '')
}

// get parent by result
// parent also has result keys
function queryParentResult (query) {
  if (query.root) { return }

  let parent = query.parent
  while (parent) {
    if (parent.root || parent.result) { return parent }
    parent = parent.parent
  }

  return undefined
}

function runArgsAdapter (argsAdapter, results, resolverName) {
  let args
  try {
    args = argsAdapter(results)
  } catch (err) {
    const msg = `Error running argsAdapter for ${resolverName}`
    throw new Error(msg, { cause: err })
  }

  if (args === null || typeof args !== 'object') {
    throw new TypeError(`argsAdapter did not return an object. returned ${args}.`)
  }

  return args
}

module.exports = {
  createQueryNode,
  createQuery,
  createDeferredQuery,
  addDeferredQueryField,

  queryParentResult,

  buildQuery,
  toArgsAdapterInput
}
