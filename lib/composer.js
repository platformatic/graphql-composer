'use strict'

const { GraphQLError, buildClientSchema, buildSchema, introspectionFromSchema, printSchema } = require('graphql')
const { getIntrospectionQuery } = require('graphql')
const fastify = require('fastify')
const mercurius = require('mercurius')

const { fetchSubgraphSchema, makeGraphqlRequest } = require('./network')
const { validateComposerOptions } = require('./validation')
const { QUERY_TYPE, MUTATION_TYPE, SUBSCRIPTION_TYPE, mergeTypes, getMainType, createType, createField, createFieldId } = require('./fields')
const { buildQuery, queryParentResult } = require('./query-builder')
const { collectQueries } = require('./query-lookup')
const { unwrapFieldTypeName, objectDeepClone, pathJoin, schemaTypeName } = require('./utils')
const { mergeResult } = require('./result')
const { entityKeys } = require('./entity')
const { createDefaultHeadersAdapter, headersOfRawHeaders } = require('./headers')
const { subscribeToSubgraph, subscriptionUrl, withProperties, withoutConnectionHeaders } = require('./subscription')

const COMPOSER_SUBGRAPH_NAME = '__composer__'

/**
 * build the introspection of a subgraph from its SDL, in the same shape
 * as the one returned by the subgraph to the default introspection query
 * @param {string} sdl
 * @returns {Object} introspection, { __schema }
 */
function introspectionFromSdl (sdl) {
  return introspectionFromSchema(buildSchema(sdl), {
    specifiedByUrl: false,
    directiveIsRepeatable: false,
    schemaDescription: false,
    inputValueDeprecation: false,
    oneOf: false
  })
}

/**
 * @typedef {Object} ComposerField
 * @property {Object} src - graphql field definition
 * @property {string} typeName - field type name, for example "Author"
 * @property {Resolver} resolver
 */

/**
 * fields[typeName.fieldName][subgraphName] = { src, typeName, resolver }
 * @typedef {Object.<string, Object.<string, ComposerField>>} ComposerFields
 * @example fields['Book.id']['books-subgraph'] = { src, typeName, resolver }
 */

/**
 * @typedef {Object} ComposerType
 * @property {Object} src - graphql type definition
 * @property {Map<string, ComposerField>} fields - type field's, where the key is the field name
 * @property {Entity} entity
 */

/**
 * types[typeName][subgraphName] = { src, fields, entity }
 * @typedef {Object.<string, Object.<string, ComposerType>>} ComposerTypes
 * @example types['Book']['books-subgraph'] = { src, fields, entity }
 */

class Composer {
  constructor (options = {}) {
    this.mergedSchema = { _built: false }
    this.schemas = []
    this.mainTypes = new Set()
    // the Query, Mutation and Subscription type names actually seen in the subgraphs
    this.mainTypeNames = new Set()
    // the subgraphs that publish at least one Subscription field, when subscriptions are composed
    this.subscriptionSubgraphs = new Set()
    // the Subscription type names actually seen in the subgraphs
    this.subscriptionTypeNames = new Set()
    this.resolvers = Object.create(null)

    const v = validateComposerOptions(options)

    this.logger = v.logger
    this.schemaOptions = {
      [QUERY_TYPE]: {
        schemaPropertyName: 'queryType',
        name: v.queryTypeName
      },
      [MUTATION_TYPE]: {
        schemaPropertyName: 'mutationType',
        name: v.mutationTypeName
      },
      [SUBSCRIPTION_TYPE]: {
        schemaPropertyName: 'subscriptionType',
        name: v.subscriptionTypeName
      }
    }
    this.subscriptions = v.subscriptions
    this.subscriptionQueueSize = v.subscriptionQueueSize
    this.subscriptionAckTimeout = v.subscriptionAckTimeout
    this.subscriptionLimit = v.subscriptionLimit
    this.subscriptionKeepAlive = v.subscriptionKeepAlive
    // the subscriptions each connection of a client has now, by the request it was upgraded by
    this.subscriptionsOfRequest = new WeakMap()
    this.addEntitiesResolvers = v.addEntitiesResolvers
    this.onSubgraphError = v.onSubgraphError
    this.onConflict = v.onConflict
    this.subgraphs = v.subgraphs
    this.defaultArgsAdapter = v.defaultArgsAdapter
    this.headersAdapter = createDefaultHeadersAdapter()
    this.composeEndpointMissCache = v.composeEndpointMissCache ?? new Map()

    if (this.addEntitiesResolvers) {
      this.entities = v.entities
    } else {
      this.entities = undefined
    }

    /** @type ComposerTypes */
    this.types = {}
    /** @type ComposerFields */
    this.fields = {}
    // `getTypes` and `getFields` by subgraph name: what a query, or the event of a subscription,
    // plans against; they are computed when first needed and dropped when a type or a field is added
    this.typesBySubgraph = new Map()
    this.fieldsBySubgraph = new Map()

    this.aliases = {}
  }

  toSchema () {
    const schema = {
      queryType: undefined,
      mutationType: undefined,
      subscriptionType: undefined,
      types: [],
      // TODO support directives
      directives: []
    }

    for (const mainType of this.mainTypes.values()) {
      const s = this.schemaOptions[mainType]
      schema[s.schemaPropertyName] = { name: s.name }
    }

    for (const type of this.mergedSchema.types.values()) {
      schema.types.push(type.src)
    }

    return { __schema: schema }
  }

  toSdl () {
    return printSchema(buildClientSchema(this.toSchema()))
  }

  async compose () {
    this.schemas = await this.fetchSubgraphSchemas()

    for (let i = 0; i < this.schemas.length; ++i) {
      this.mergeSchema(this.schemas[i])
    }

    if (this.addEntitiesResolvers) {
      await this.setupComposerSubgraph()
    }

    this.buildMergedSchema()
    this.buildSharedFieldResolvers()
  }

  // TODO return a copy to avoid writes on resolvers
  getResolvers () {
    return { ...this.resolvers }
  }

  // TODO memoize
  deferredSubgraph (fieldId) {
    const field = this.fields[fieldId]
    if (!field) {
      throw new Error('DEFERRED_SUBGRAPH_NO_FIELD')
    }

    // TODO can the field be resolved by multiple subgraphs?
    const subgraphNames = Object.keys(field)
    if (subgraphNames.length === 1) {
      return subgraphNames[0]
    }

    // ignore COMPOSER_SUBGRAPH_NAME because can't resolve fields
    return subgraphNames.filter(s => s !== COMPOSER_SUBGRAPH_NAME)[0]
  }

  buildMergedSchema () {
    this.mergedSchema = {
      types: new Map(),
      _built: false
    }

    const typeNames = Object.keys(this.types)
    // TODO handle different Query or Mutation type name between subgraphs
    for (let i = 0; i < typeNames.length; ++i) {
      const typeName = typeNames[i]

      const subgraphNames = Object.keys(this.types[typeName])
      for (let j = 0; j < subgraphNames.length; ++j) {
        const subgraphName = subgraphNames[j]

        const type = this.types[typeName][subgraphName]

        const t = this.mergedSchema.types.get(typeName)

        // TODO add option to rename, mask or hide conflicting fields
        this.mergedSchema.types.set(typeName, t ? mergeTypes(t, type, this.onConflict) : objectDeepClone(type))
      }
    }

    this.mergedSchema._built = true
  }

  /**
   * setup a dry service as composer node
   */
  async setupComposerSubgraph () {
    const { schema, resolvers, entities } = this.resolveEntities()

    // no entities to add, no need the composer subgraph
    if (!schema) { return }

    const instance = fastify()
    instance.register(mercurius, { schema, resolvers })
    instance.get('/i', (_, reply) => reply.graphql(getIntrospectionQuery()))
    await instance.ready()

    const subgraphName = COMPOSER_SUBGRAPH_NAME

    // set entities both in composer and each subgraph
    const subgraph = {
      name: subgraphName,
      server: {
        instance,
        graphqlEndpoint: '/graphql'
      },
      entities: new Map(Object.entries(entities))
    }
    this.subgraphs.set(subgraphName, subgraph)

    // collect all the alias
    // ! aliases works only in options.entities with "addEntitiesResolvers"
    for (const entityName of Object.keys(this.entities)) {
      const entity = this.entities[entityName]

      // fill entities in composer
      this.setEntity(entityName, entity.subgraph, entity)
      this.types[entityName][entity.subgraph].entity = entity

      if (entity.fkeys) {
        for (const fkey of entity.fkeys) {
          if (!fkey.as) { continue }
          const fieldId = createFieldId(entityName, fkey.as)
          this.setAlias(fieldId, subgraphName, { ...fkey, parentType: entityName, entity, mode: 'fkey' })
        }
      }

      if (entity.many) {
        for (const many of entity.many) {
          if (!many.as) { continue }
          const fieldId = createFieldId(entityName, many.as)
          this.setAlias(fieldId, subgraphName, { ...many, parentType: entityName, entity, mode: 'many' })
        }
      }
    }

    const introspection = await instance.inject('/i')
    const subgraphSchema = JSON.parse(introspection.body).data
    subgraphSchema.subgraphName = subgraphName

    this.mergeSchema(subgraphSchema)

    // add aliases in fields and types
    for (const fieldId of Object.keys(this.aliases)) {
      const alias = this.aliases[fieldId][subgraphName]
      const t = this.types[alias.parentType][alias.entity.subgraph]
      const field = this.fields[fieldId][subgraphName].src
      const f = this.addField(alias.parentType, field, alias.subgraph, t, alias.resolver)
      t.fields.set(alias.as, f)
      f.type = this.types[f.typeName][subgraphName]
    }
  }

  async fetchSubgraphSchemas () {
    const subgraphs = Array.from(this.subgraphs.values())

    const requests = subgraphs.map(async (subgraph) => {
      // the subgraph schema is provided, no need to fetch it from the subgraph server
      if (subgraph.sdl !== undefined) {
        return introspectionFromSdl(subgraph.sdl)
      }
      return fetchSubgraphSchema(subgraph.server, this.composeEndpointMissCache)
    })

    const responses = await Promise.allSettled(requests)
    const schemas = []

    for (let i = 0; i < responses.length; ++i) {
      const { status, value: introspection } = responses[i]
      const subgraph = subgraphs[i]

      if (status !== 'fulfilled') {
        const source = subgraph.sdl === undefined ? `'${subgraph.server.host}'` : 'the provided SDL'
        const msg = `Could not process schema for subgraph '${subgraph.name}' from ${source}`

        this.onSubgraphError(new Error(msg, { cause: responses[i].reason }), subgraph.name)
        continue
      }

      introspection.subgraphName = subgraph.name
      schemas.push(introspection)
    }

    return schemas
  }

  // TODO test subgraph with different Query, Mutation or Subscription names
  mergeSchema ({ __schema: schema, subgraphName }) {
    if (!schema) {
      return
    }

    for (let i = 0; i < schema.types.length; ++i) {
      let schemaType = schema.types[i]

      // Ignore built in types
      if (schemaType.name.startsWith('__')) {
        continue
      }

      // the Subscription type is left out unless subscriptions are composed: the supergraph would
      // have a type that nothing resolves, and the schema built of it takes it for its subscription type
      if (!this.subscriptions && schema.subscriptionType?.name === schemaType.name) {
        continue
      }

      // Query, Mutation or Subscription
      const mainType = getMainType(schema, schemaType, this.subscriptions)

      // the Subscription type of a subgraph is the supergraph's, named by `subscriptionTypeName`
      // whatever the subgraph calls it: the type, its resolvers and its fields go by that name
      if (mainType === SUBSCRIPTION_TYPE && schemaType.name !== this.schemaOptions[SUBSCRIPTION_TYPE].name) {
        schemaType = { ...schemaType, name: this.schemaOptions[SUBSCRIPTION_TYPE].name }
      }
      const typeName = schemaType.name

      if (mainType) {
        this.mainTypes.add(mainType)
        this.mainTypeNames.add(typeName)
        if (mainType === SUBSCRIPTION_TYPE) {
          this.subscriptionTypeNames.add(typeName)
        }
      }

      if (!Array.isArray(schemaType.fields)) {
        this.addType(typeName, subgraphName, schemaType)
        continue
      }

      const entity = this.getEntity(typeName, subgraphName)
      const type = this.addType(typeName, subgraphName, schemaType, entity)
      type.fields = new Map()
      for (let i = 0; i < schemaType.fields.length; ++i) {
        const field = schemaType.fields[i]
        let resolver

        if (mainType) {
          resolver = mainType === SUBSCRIPTION_TYPE
            ? this.createSubscriptionResolver({ typeName, subgraphName, fieldSrc: field })
            : this.createResolver({ typeName, subgraphName, fieldSrc: field })

          if (mainType === SUBSCRIPTION_TYPE) {
            this.subscriptionSubgraphs.add(subgraphName)
          }

          this.resolvers[typeName] ??= Object.create(null)
          this.resolvers[typeName][field.name] = resolver
        }

        // TODO alias for conflicting types, for example
        // subgraph#1: type Pizza { id: ID }
        // subgraph#2: type Pizza { id: Int! }
        // options: { ... subgraph#1: { entities: { Pizza: { id: { as: 'optionalId' ...
        // result: type Pizza { optionalId: ID (from subgraph#1), id: Int! (from subgraph#2) }

        // TODO option to hide fields
        // note: type may not be available at this point, only typeName

        const f = this.addField(typeName, field, subgraphName, type, resolver)
        type.fields.set(field.name, f)
      }
    }

    // fill types in fields by typename
    for (const fieldId of Object.keys(this.fields)) {
      for (const subgraphName of Object.keys(this.fields[fieldId])) {
        const f = this.fields[fieldId][subgraphName]
        f.type = this.types[f.typeName][subgraphName]
      }
    }
  }

  addType (typeName, subgraphName, type, entity) {
    if (this.types[typeName] && this.types[typeName][subgraphName]) {
      return this.types[typeName][subgraphName]
    }

    this.typesBySubgraph.clear()
    const t = createType({ name: typeName, src: type, entity })
    if (!this.types[typeName]) {
      this.types[typeName] = { [subgraphName]: t }
      return t
    }

    this.types[typeName][subgraphName] = t
    return t
  }

  addField (parentTypeName, field, subgraphName, parent, resolver) {
    const fieldId = createFieldId(parentTypeName, field.name)

    if (this.fields[fieldId] && this.fields[fieldId][subgraphName]) {
      this.logger.warn('TODO field already exists on subgraph')
      return
    }

    this.fieldsBySubgraph.clear()
    const typeName = unwrapFieldTypeName(field)
    const f = createField({ name: field.name, typeName, src: field, parent, resolver })
    if (!this.fields[fieldId]) {
      this.fields[fieldId] = { [subgraphName]: f }
      return f
    }

    this.fields[fieldId][subgraphName] = f
    return f
  }

  setEntity (typeName, subgraphName, entity) {
    const subgraph = this.subgraphs.get(subgraphName)
    if (subgraph) {
      subgraph.entities.set(typeName, entity)
    }
  }

  getEntity (typeName, subgraphName) {
    const subgraph = this.subgraphs.get(subgraphName)
    if (subgraph) {
      return subgraph.entities.get(typeName)
    }
  }

  /**
   * get existing types on subgraph, memoized until a type is added
   */
  getTypes (subgraphName) {
    const memoized = this.typesBySubgraph.get(subgraphName)
    if (memoized) { return memoized }

    const types = {}
    const typeNames = Object.keys(this.types)
    for (let i = 0; i < typeNames.length; ++i) {
      const typeName = typeNames[i]

      const subgraphNames = Object.keys(this.types[typeName])
      for (let j = 0; j < subgraphNames.length; ++j) {
        const s = subgraphNames[j]
        if (s !== subgraphName) { continue }

        types[typeName] = this.types[typeName][s]
      }
    }
    this.typesBySubgraph.set(subgraphName, types)
    return types
  }

  /**
   * get existing fields on subgraph, memoized until a field is added
   */
  getFields (subgraphName) {
    const memoized = this.fieldsBySubgraph.get(subgraphName)
    if (memoized) { return memoized }

    const fields = {}
    const fieldIds = Object.keys(this.fields)
    for (let i = 0; i < fieldIds.length; ++i) {
      const fieldName = fieldIds[i]

      const subgraphNames = Object.keys(this.fields[fieldName])
      for (let j = 0; j < subgraphNames.length; ++j) {
        const s = subgraphNames[j]
        if (s !== subgraphName) { continue }

        fields[fieldName] = this.fields[fieldName][s]
      }
    }
    this.fieldsBySubgraph.set(subgraphName, fields)
    return fields
  }

  // an alias must:
  // - exists in gql schema/s
  // - have a resolver
  // alias key: Type.field#sourceSubgraph where sourceSubgraph is the subgraph where it will be resolved/replaced
  // note! alias.subgraph is the subgraph for the resolver, see that as alias[subgraphSource].subgraphTarget
  setAlias (fieldId, subgraphName, alias) {
    if (!this.aliases[fieldId]) {
      this.aliases[fieldId] = { [subgraphName]: alias }
      return
    }
    this.aliases[fieldId][subgraphName] = alias
  }

  // TODO memoize
  // subgraphName is the subgraph that resolves the alias
  getAlias (fieldId, subgraphName) {
    const alias = this.aliases[fieldId]
    if (!alias) { return }
    return Object.values(alias).find(a => a.subgraph === subgraphName)
  }

  createResolver ({ typeName, subgraphName, fieldSrc }) {
    return async (parent, args, context, info) => {
      return this.runResolver({ typeName, subgraphName, fieldSrc, parent, args, context, info })
    }
  }

  async runResolver ({ typeName, subgraphName, fieldSrc, parent, args, context, info }) {
    const { queries, order } = this.collectQueries({
      typeName,
      subgraphName,
      fieldSrc,
      parent,
      args,
      context,
      info
    })

    const result = await this.runQueries(queries, order, context)
    return result[fieldSrc.name]
  }

  /**
   * the resolver of a Subscription field: `subscribe` opens the subscription to the subgraph, and
   * `resolve` completes each event it publishes, with the fields other subgraphs resolve of its entities
   */
  createSubscriptionResolver ({ typeName, subgraphName, fieldSrc }) {
    return {
      subscribe: async (parent, args, context, info) => {
        return this.runSubscription({ typeName, subgraphName, fieldSrc, parent, args, context, info })
      },
      resolve: async (payload, args, context, info) => {
        return this.resolveSubscriptionEvent({ typeName, subgraphName, fieldSrc, payload, args, context, info })
      }
    }
  }

  /**
   * subscribe to the subgraph that owns a Subscription field, with the headers of the request of
   * the client, and return the iterator of the events it publishes
   *
   * The subscription sent to the subgraph is built as a query is: the fields of the client's
   * selection the subgraph resolves, and the keys of the entities the others resolve.
   * Closing the iterator, as the client's unsubscribe or disconnect does, closes the subscription
   * to the subgraph. The subscription of a subgraph that closes, or answers with errors, throws.
   */
  async runSubscription ({ typeName, subgraphName, fieldSrc, parent, args, context, info }) {
    const { queries } = this.collectQueries({
      typeName,
      subgraphName,
      fieldSrc,
      parent,
      args,
      context,
      info
    })

    // the root query is the one of the root field, whatever the order the others are collected in
    const [path, q] = Array.from(queries).find(([, query]) => query.root) ?? []
    if (!q) {
      // as for a query, the root field of a non-null or a list scalar type is not collected
      throw new Error(`Cannot subscribe to ${typeName}.${fieldSrc.name}: no field of subgraph '${subgraphName}' to ask for`)
    }

    const { query } = buildQuery(q.query, this.getParentResult(q, path.split('#')[0]))

    const headers = this.upgradeRequestHeaders(context)
    const url = await subscriptionUrl(this.subgraphs.get(subgraphName).server)
    // the credentials of the client stay out of the log
    const { cookie, authorization, ...logged } = headers ?? {}
    this.logger.debug({ subgraph: subgraphName, url, query, headers: logged }, 'run subgraph subscription')

    // each subscription of a client is a connection of its own to the subgraph: a connection of the
    // client has as many of them at once as `subscriptionLimit` allows
    const request = context.reply.request
    const subscriptions = this.subscriptionsOfRequest.get(request) ?? 0
    if (subscriptions >= this.subscriptionLimit) {
      throw new Error(`Cannot subscribe to ${typeName}.${fieldSrc.name}: a connection may have ${this.subscriptionLimit} subscriptions at once`)
    }

    const events = subscribeToSubgraph({
      subgraphName,
      url,
      headers,
      query,
      queueSize: this.subscriptionQueueSize,
      ackTimeout: this.subscriptionAckTimeout,
      keepAlive: this.subscriptionKeepAlive,
      onStop: () => this.subscriptionsOfRequest.set(request, this.subscriptionsOfRequest.get(request) - 1)
    })
    this.subscriptionsOfRequest.set(request, subscriptions + 1)

    // the plan is the same for each event: when nothing is asked of another subgraph, an event is
    // the result of the root field as the subgraph sent it, and is not planned again
    return queries.size < 2 ? withProperties(events, { passThrough: true }) : events
  }

  /**
   * the context of the connection of a client, for the server that serves the subscriptions: what a
   * subscription is opened to the subgraph with, as the server's hooks left it
   *
   * The server gives it to the connection when the client's `connection_init` arrives, which is
   * after the hooks of the upgrade request ran, and before the server adds the payload of
   * `connection_init` to the headers of the request, as Mercurius does when the client subscribes.
   * With Mercurius, `subscription: { context: (socket, request) => composer.subscriptionContext(socket, request) }`.
   * It holds the headers of the request at that moment, as a copy, so that what is added to the
   * request later is not in it.
   * @param {Object} socket the connection of the client
   * @param {Object} request the upgrade request of the connection
   * @returns {{ subscriptionHeaders: Object }}
   */
  subscriptionContext (socket, request) {
    return { subscriptionHeaders: { ...request.headers } }
  }

  /**
   * the headers a subscription is opened to the subgraph with, adapted as the headers of a query
   * are: the ones of the upgrade request the connection of the client was opened by
   *
   * Those are the `subscriptionHeaders` of the context when the server gave the connection its
   * context by `subscriptionContext`, that is, the headers of the request after the server's hooks
   * ran, so that a header a hook sets, or replaces, reaches the subgraph as the hook left it.
   * Otherwise, they are the headers the client sent in the upgrade request, those of
   * `rawHeaders` of the incoming message.
   *
   * They are never the `headers` of the request at the time of the subscription: a server that
   * serves subscriptions may add to them what the client sends in the messages of its connection
   * (Mercurius adds the payload of `connection_init`), and what a client sends there is not what a
   * proxy in front of the composer or the hooks of its server checked. Forwarding it would let a
   * client set, or add to, a header the subgraph trusts to identify the caller, and a payload that
   * is not a legal header would not be sent at all.
   */
  upgradeRequestHeaders (context) {
    const headers = context.subscriptionHeaders ?? headersOfRawHeaders(context.reply.request.raw.rawHeaders)
    return this.headersAdapter(headers)
  }

  /**
   * resolve an event of a subscription: the `data` the subgraph published is the result of the root
   * query, and what the client selects of the entities of other subgraphs is queried as for a query,
   * unless the subscription asks nothing of another subgraph (`passThrough`, known when it is
   * subscribed to)
   *
   * The `errors` of the event fail the fields they are for, and only for this event: see `raiseEventErrors`.
   */
  async resolveSubscriptionEvent ({ typeName, subgraphName, fieldSrc, payload, args, context, info }) {
    const { data, errors, passThrough } = payload
    let value = data?.[fieldSrc.name]

    if (!passThrough && value != null) {
      const { queries, order } = this.collectQueries({
        typeName,
        subgraphName,
        fieldSrc,
        parent: data,
        args,
        context,
        info
      })

      // nothing to ask other subgraphs of: no entity is selected, or the event has none
      if (queries.size >= 2) {
        const result = await this.runQueries(queries, order, context, data)
        value = result[fieldSrc.name]
      }
    }

    return errors ? this.raiseEventErrors(value, errors) : value
  }

  /**
   * fail what the errors of an event of a subscription are for
   *
   * The subgraph answered the event with errors and the partial data they leave: an error with the
   * path of a field of the data (the first key of a path is the root field) takes the place of its value, and the server fails that field, as it
   * does for a resolver that returns an error, at its path in the supergraph's response and with
   * the message and the `extensions` of the subgraph's. The partial data stays. An error that has no such
   * path, one for the root field itself for example, is thrown, and fails the root field.
   * @param {*} value the data of the root field of the event
   * @param {Object[]} errors the errors of the event, as the subgraph sent them
   * @returns {*} the value, with the errors in it
   */
  raiseEventErrors (value, errors) {
    let unplaced
    for (const { message, path, extensions } of errors) {
      const error = new GraphQLError(message, { extensions })
      const parent = path?.length > 1
        ? path.slice(1, -1).reduce((node, key) => node?.[key], value)
        : undefined

      if (parent !== null && typeof parent === 'object') {
        parent[path.at(-1)] = error
      } else {
        unplaced ??= error
      }
    }

    if (unplaced) { throw unplaced }
    return value
  }

  /**
   * resolve a Query, Mutation or Subscription field that more than one subgraph publishes, by `onConflict`;
   * unset warns and takes the last subgraph's resolver while `mergeTypes` keeps the first
   * subgraph's enum values, so a call can validate against one subgraph and run against another
   */
  buildSharedFieldResolvers () {
    for (const fieldId of Object.keys(this.fields)) {
      const typeName = fieldId.slice(0, fieldId.indexOf('.'))
      if (!this.mainTypeNames.has(typeName)) { continue }

      const subgraphNames = Object.keys(this.fields[fieldId]).filter(s => s !== COMPOSER_SUBGRAPH_NAME)
      if (subgraphNames.length < 2) { continue }

      const fieldName = fieldId.slice(typeName.length + 1)
      const where = `${fieldId} is published by subgraphs ${subgraphNames.join(', ')}`

      if (this.onConflict === undefined) {
        this.logger.warn({ fieldId, subgraphs: subgraphNames }, `${where}: resolved by the last subgraph, set onConflict to choose how`)
        continue
      }

      if (this.onConflict === 'error') {
        throw new Error(`Cannot compose ${where}: set onConflict to "route", "first" or "last" to resolve it`)
      }

      if (this.onConflict === 'first' || this.onConflict === 'last') {
        const winner = this.onConflict === 'first' ? subgraphNames[0] : subgraphNames[subgraphNames.length - 1]
        this.logger.warn({ fieldId, subgraphs: subgraphNames, winner }, `${where}: resolved by subgraph ${winner} (onConflict: ${this.onConflict})`)
        this.resolvers[typeName][fieldName] = this.fields[fieldId][winner].resolver
        continue
      }

      this.assertSameSignature(fieldId, subgraphNames, where)
      const { argName, routes } = this.sharedFieldDiscriminator(fieldId, subgraphNames, where)
      this.assertSameDefaults(fieldId, subgraphNames, where, argName)
      this.logger.debug({ fieldId, argName, routes: Object.fromEntries(routes) }, 'route shared field by enum argument')

      this.resolvers[typeName][fieldName] = this.subscriptionTypeNames.has(typeName)
        ? this.createRoutedSubscriptionResolver({ typeName, fieldId, argName, routes })
        : this.createRoutedResolver({ typeName, fieldId, argName, routes })
    }
  }

  // a routed call is validated against the merged schema, which carries the first publisher's
  // signature, then sent to whichever subgraph owns the value: a valid call must be valid there too
  assertSameSignature (fieldId, subgraphNames, where) {
    const signatures = new Map()
    for (const subgraphName of subgraphNames) {
      signatures.set(subgraphName, printFieldSignature(this.fields[fieldId][subgraphName].src))
    }

    if (new Set(signatures.values()).size > 1) {
      const listed = Array.from(signatures, ([s, sig]) => `${s}: ${sig}`).join('; ')
      throw new Error(`Cannot compose ${where}: the signatures differ (${listed})`)
    }
  }

  // an argument the client leaves out is sent without a value, so the receiving subgraph applies
  // its own default: they must agree. The routing argument is exempt: a subgraph can only default
  // it to a value it owns, and a call left to the merged (first) default is routed there
  assertSameDefaults (fieldId, subgraphNames, where, routingArgName) {
    const defaults = new Map()
    for (const subgraphName of subgraphNames) {
      const args = (this.fields[fieldId][subgraphName].src.args ?? [])
        .filter(arg => arg.name !== routingArgName && arg.defaultValue != null)
        .map(arg => `${arg.name} = ${arg.defaultValue}`)
        .sort()
      defaults.set(subgraphName, `(${args.join(', ')})`)
    }

    if (new Set(defaults.values()).size > 1) {
      const listed = Array.from(defaults, ([s, d]) => `${s}: ${d}`).join('; ')
      throw new Error(`Cannot compose ${where}: the argument defaults differ (${listed})`)
    }
  }

  /**
   * find the one argument of a shared field that routes it: an enum, declared as `Enum!` or with
   * a default value, whose values are declared by exactly one subgraph each
   * @returns {{ argName: string, routes: Map<string, string> }} routes: enum value -> subgraph name
   */
  sharedFieldDiscriminator (fieldId, subgraphNames, where) {
    const candidates = []
    const optional = []
    // the signatures are identical at this point, so the first subgraph's arguments stand for all
    const args = this.fields[fieldId][subgraphNames[0]].src.args ?? []

    for (const arg of args) {
      const enumName = enumArgTypeName(arg.type)
      if (!enumName) { continue }

      // a client may omit a nullable argument without a default, and then nothing routes the call
      if (arg.type.kind !== 'NON_NULL' && arg.defaultValue == null) {
        optional.push(arg.name)
        continue
      }

      const routes = new Map()
      let disjoint = true
      for (const subgraphName of subgraphNames) {
        for (const { name } of this.types[enumName][subgraphName].src.enumValues) {
          if (routes.has(name)) {
            disjoint = false
            break
          }
          routes.set(name, subgraphName)
        }
        if (!disjoint) { break }
      }

      if (disjoint && routes.size > 0) {
        candidates.push({ argName: arg.name, enumName, routes })
      }
    }

    if (candidates.length > 1) {
      throw new Error(`Cannot compose ${where}: more than one enum argument could route it (${candidates.map(c => c.argName).join(', ')})`)
    }

    if (candidates.length === 0) {
      const hint = optional.length > 0
        ? `; ${optional.map(name => `"${name}"`).join(', ')} is a nullable enum argument without a default value, declare it as non-null or give it a default to route by it`
        : ''
      throw new Error(`Cannot compose ${where}: no enum argument with a distinct set of values per subgraph to route by${hint}`)
    }

    // the merged enum spans every subgraph declaring it, not only the field's publishers: a value
    // from elsewhere passes validation with no subgraph to go to
    const { argName, enumName, routes } = candidates[0]
    const unroutable = []
    for (const subgraphName of Object.keys(this.types[enumName])) {
      if (subgraphName === COMPOSER_SUBGRAPH_NAME || subgraphNames.includes(subgraphName)) { continue }
      for (const { name } of this.types[enumName][subgraphName].src.enumValues) {
        if (!routes.has(name)) { unroutable.push(`${name} (${subgraphName})`) }
      }
    }
    if (unroutable.length > 0) {
      throw new Error(`Cannot compose ${where}: enum ${enumName} has values declared by subgraphs that do not publish the field, ${unroutable.join(', ')}`)
    }

    return { argName, routes }
  }

  routedSubgraph ({ fieldId, argName, routes, args }) {
    const value = args?.[argName]
    const subgraphName = routes.get(value)
    if (!subgraphName) {
      throw new Error(`No subgraph resolves ${fieldId} for ${argName}: ${String(value)}`)
    }

    return { subgraphName, fieldSrc: this.fields[fieldId][subgraphName].src }
  }

  createRoutedResolver ({ typeName, fieldId, argName, routes }) {
    return async (parent, args, context, info) => {
      const { subgraphName, fieldSrc } = this.routedSubgraph({ fieldId, argName, routes, args })
      return this.runResolver({ typeName, subgraphName, fieldSrc, parent, args, context, info })
    }
  }

  createRoutedSubscriptionResolver ({ typeName, fieldId, argName, routes }) {
    return {
      subscribe: async (parent, args, context, info) => {
        const { subgraphName, fieldSrc } = this.routedSubgraph({ fieldId, argName, routes, args })
        return this.runSubscription({ typeName, subgraphName, fieldSrc, parent, args, context, info })
      },
      resolve: async (payload, args, context, info) => {
        const { subgraphName, fieldSrc } = this.routedSubgraph({ fieldId, argName, routes, args })
        return this.resolveSubscriptionEvent({ typeName, subgraphName, fieldSrc, payload, args, context, info })
      }
    }
  }

  /**
   * collect queries starting from the resolver fn
   */
  collectQueries ({
    // resolver generator
    typeName, subgraphName, fieldSrc,
    // resolver args
    parent, args, context, info
  }) {
    const types = this.getTypes(subgraphName)
    const fields = this.getFields(subgraphName)

    const queries = new Map()
    const order = new Set()
    for (const queryFieldNode of info.fieldNodes) {
      const fieldId = createFieldId(info.parentType.name, queryFieldNode.name.value)
      // TODO createContext fn
      const context = {
        info,
        done: [],
        logger: this.logger
      }
      const q = collectQueries({
        subgraphName,
        queryFieldNode,
        fieldId,
        args,
        types,
        fields,
        aliases: this.aliases,
        root: true,
        context
      })
      this.buildQueries(q, queries, order, context)
    }

    return { queries, order }
  }

  // TODO add resolution strategy here
  // - traverse horizontally, collect by subgraph/parent resolution
  buildQueries (collectedQueries, queries, order, context) {
    for (const deferred of collectedQueries.deferreds.values()) {
      // in case of alias on deferred subgraph is not possible to get the field on lookup stage
      if (!deferred.queryNode.field) {
        deferred.queryNode.field = deferred.queryNode.parent.field
        const field = Object.values(this.fields[deferred.queryNode.fieldId])[0]
        deferred.keys = entityKeys({ field, entity: field.typeName })
      } else {
        deferred.keys = entityKeys({ field: deferred.queryNode.field, entity: deferred.queryNode.field.typeName })
      }

      const deferredQueriesBatch = this.buildDeferredQueries(deferred, context)
      for (const deferredQueries of deferredQueriesBatch) {
        this.buildQueries(deferredQueries, queries, order, context)
      }
    }

    // fill queries info
    for (let [path, query] of collectedQueries.queries) {
      const currentQuery = queries.get(path)
      if (currentQuery) {
        query = mergeQueries(currentQuery, query)
      }

      // TODO calculate if entity keys are needed: keys are not needed when there are no deferred queries depending on quering entity
      // TODO add entities data here: node, parent, as, resolver...
      query.query.selection.push(
        ...entityKeys({ field: query.field, subgraph: query.subgraphName }).map(key => ({ key })))

      // append deferred queries
      queries.set(path, query)
      // a path that is collected again, for a root field that is selected more than once, goes
      // after the deferred queries collected since: they are run in the reverse order, and the
      // root query is the first to run
      order.delete(path)
      order.add(path)
    }
  }

  buildDeferredQueries (deferred, context) {
    this.logger.debug(' > composer.buildDeferredQueries')

    const queries = []
    const subgraphs = {}
    // group deferred fields by fields parent, and indirectly by subgraph
    for (const { fieldName } of deferred.fields) {
      const fieldId = createFieldId(deferred.queryNode.field.typeName, fieldName)
      const subgraphName = this.deferredSubgraph(fieldId)
      // TODO throw if no subgraph

      const alias = this.getAlias(fieldId, subgraphName)
      if (alias) {
        this.addDeferredSubgraph(subgraphs, alias.subgraph, alias.type, deferred.keys, deferred.queryNode)
      } else {
        this.addDeferredSubgraph(subgraphs, subgraphName, deferred.queryNode.field.typeName, deferred.keys, deferred.queryNode)
        subgraphs[subgraphName].fields.push({ fieldName })
      }
    }

    for (const subgraphName of Object.keys(subgraphs)) {
      const d = subgraphs[subgraphName]
      const types = this.getTypes(subgraphName)
      const fields = this.getFields(subgraphName)
      const selection = d.fields.map(f => f.fieldName)

      const fieldId = 'Query.' + d.resolver.name

      // collectQueries on deferred subgraph
      const q = collectQueries({
        subgraphName,
        parent: deferred.queryNode,
        queryFieldNode: deferred.queryNode.queryFieldNode,
        path: deferred.queryNode.path,
        fieldId,
        selection: selection.length > 0 ? selection : null,
        types,
        fields,
        aliases: this.aliases,
        context,
        // args?
        resolver: d.resolver
      })

      for (const query of q.queries.values()) {
        query.query.selection.push({ field: d.entity.pkey })
      }

      queries.push(q)
    }

    return queries
  }

  addDeferredSubgraph (subgraphs, subgraphName, typeName, keys, queryNode) {
    if (subgraphs[subgraphName]) { return }

    const entity = this.getEntity(typeName, subgraphName)
    if (!entity) {
      this.logger.error({ entityName: typeName, subgraphName }, 'missing entity, unable to compute deferred query')
      throw new Error('UNABLE_BUILD_DEFERRED_QUERY_MISSING_ENTITY')
    }

    const resolver = deferredResolver(entity, keys, subgraphName)
    subgraphs[subgraphName] = { fields: [], resolver, entity, queryNode }
  }

  /**
   * run queries to fullfil a request
   *
   * TODO setup queries plan here
   * TODO collect queries by: subgraph, non-dependent, fields, keys for entities involved
   * TODO run parallel / same subgraph when possible
   * @param {Map<String, QueryNode>} queries map (path, queryNode)
   * @param {Set<String>} order paths
   * @param {Object} context context
   * @param {Object} [rootData] the data of the root query, when it is not to be sent to the subgraph:
   * an event of a subscription, the subgraph published
   * @returns {*} merged result
   */
  async runQueries (queries, order, context, rootData) {
    const result = {}
    // the request of an event is not the one of the client's connection
    const headers = rootData === undefined
      ? this.headersAdapter(context.reply.request.headers)
      : withoutConnectionHeaders(this.upgradeRequestHeaders(context))

    // ! Set need to be reversed from inserting order
    order = Array.from(order).reverse()

    for (const p of order) {
      const q = queries.get(p)
      const path = p.split('#')[0]
      const parentResult = this.getParentResult(q, path)

      // of an event, what is asked of other subgraphs is a query: only the root is the subscription
      if (rootData !== undefined && !q.root) {
        q.query.operation = 'query'
      }

      const { query, fieldName, keys } = buildQuery(q.query, parentResult)
      // TODO query can have variables
      this.logger.debug({ subgraph: q.subgraphName, path, query, headers }, 'run subgraph query')

      let data = rootData
      if (!q.root || rootData === undefined) {
        const server = this.subgraphs.get(q.subgraphName).server
        data = await makeGraphqlRequest({ query, server, headers })
      }

      this.logger.debug({ path, query, data }, 'query result')

      q.result = data[fieldName]
      q.keys = keys

      mergeResult(result, path, q, parentResult)
    }

    return result
  }

  /**
   * collect parent info by result to build query and merge the result
   */
  getParentResult (queryNode, path) {
    const q = queryParentResult(queryNode)
    const result = {
      path: [],
      data: undefined,
      keys: {
        self: queryNode.field.type.entity?.pkey,
        parent: undefined
      }
    }

    if (!q) {
      return result
    }

    result.data = q.result

    // keys here are from "buildQuery"
    if (q.keys.length > 0) {
      const queryParentKey = parentKey(q.keys, path, queryNode.field.typeName)
      if (queryParentKey) {
        result.path = pathJoin(queryParentKey.path, queryParentKey.key).split('.')
        result.keys.parent = result.path.at(-1)

        if (queryParentKey.as) {
          result.as = queryParentKey.as
          result.many = queryParentKey.many
        }
      }
    }

    if (!result.keys.parent) {
      result.keys.parent = q.field.type.entity?.pkey
      result.path = [pathJoin(path, result.keys.parent)]
    }

    return result
  }

  /**
   * generate schema and resolvers to resolve subgraphs entities
   * from sugraphs schemas and entities configuration
   */
  resolveEntities () {
    const topSchema = []
    const topResolvers = { Query: {} }
    const topEntities = new Map()
    const topSchemaQueries = []
    const topQueriesResolvers = {}

    const entityNames = Object.keys(this.entities)

    if (entityNames.length < 1) {
      return { schema: undefined, resolvers: undefined, entities: undefined }
    }

    for (const entityName of entityNames) {
      const entity = this.entities[entityName]

      const e = {
        subgraph: entity.subgraph,
        resolver: entity.resolver,
        pkey: entity.pkey,
        fkeys: new Map(),
        many: new Map()
      }

      const entitySchemaFields = {}
      const entityResolverFields = {}

      // pkey
      const type = schemaTypeName(this.types, entity.subgraph, entityName, entity.pkey)
      entitySchemaFields[entity.pkey] = type

      // fkeys
      if (entity.fkeys) {
        for (const fkey of entity.fkeys) {
          setEntityFKey(e.fkeys, fkey)
          entitySchemaFields[fkey.as] = fkey.type
        }
      }

      // many
      if (entity.many) {
        for (const many of entity.many) {
          setEntityMany(e.many, many)
          entitySchemaFields[many.as] = `[${many.type}]`
        }
      }
      const fields = Object.entries(entitySchemaFields)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ')

      topEntities.set(entityName, e)
      topSchema.push(`type ${entityName} { ${fields} }`)
      topResolvers[entityName] = entityResolverFields
    }

    // cleanup outcome

    for (const entity of topEntities.values()) {
      entity.fkeys = Array.from(entity.fkeys.values())
      entity.many = Array.from(entity.many.values())
    }

    if (topSchemaQueries.length > 0) {
      topSchema.push(`type Query {\n  ${topSchemaQueries.join('\n  ')}\n}`)
      topResolvers.Query = topQueriesResolvers
    } else {
      topSchema.push('type Query {\n  _composer: String \n}')
      topResolvers.Query = { _composer: function _composer () { return '_composer' } }
    }

    for (const name of Object.keys(topEntities)) {
      const entity = topEntities[name]
      entity.fkeys = Array.from(entity.fkeys.values())
      entity.many = Array.from(entity.many.values())
    }

    return {
      schema: topSchema.join('\n\n'),
      resolvers: topResolvers,
      entities: Object.fromEntries(topEntities)
    }
  }
}

// the enum type name of an argument declared as `Enum` or `Enum!`; lists and other kinds do not
// route, a call has to land on exactly one subgraph
function enumArgTypeName (type) {
  const t = type.kind === 'NON_NULL' ? type.ofType : type
  return t.kind === 'ENUM' ? t.name : undefined
}

// an introspection type reference as SDL, for example `[Book!]!`
function printTypeRef (type) {
  if (type.kind === 'NON_NULL') { return `${printTypeRef(type.ofType)}!` }
  if (type.kind === 'LIST') { return `[${printTypeRef(type.ofType)}]` }
  return type.name
}

// a field's return type and argument types as SDL, argument order and defaults aside, to compare
// across subgraphs
function printFieldSignature (field) {
  const args = (field.args ?? [])
    .map(arg => `${arg.name}: ${printTypeRef(arg.type)}`)
    .sort()
  return `(${args.join(', ')}): ${printTypeRef(field.type)}`
}

// TODO improve code logic, add unit tests
// key should be selected by parent type, as it is for parent/many
function parentKey (keys, path, type) {
  let pkey
  const fkeys = []

  for (const k of keys) {
    // ok-ish
    if (k.pkey) {
      pkey = k.pkey
      continue
    }

    if (path.indexOf(k.resolverPath) !== 0) { continue }

    // ok
    if (k.parent && type === k.typeName) {
      if (k.parent.many) {
        return {
          as: k.many.as,
          many: k.many,
          key: k.many.fkey,
          path: pathJoin(k.resolverPath, k.many.as)
        }
      }
    }

    // TODO improve
    if (k.fkey) {
      fkeys.push(k)
    }
  }

  // TODO should be removed and fkey should be returned in the loop above as soon as the fkey is been detected
  if (fkeys.length > 0) {
    const k = fkeys[0]
    return { key: k.fkey.field ?? k.fkey.pkey, path: k.resolverPath }
  }

  if (pkey) { return { key: pkey, path } }
}

function deferredResolver (entity, deferredKeys, subgraphName) {
  if (!deferredKeys || deferredKeys.length < 1) {
    return entity.resolver
  }

  for (const key of deferredKeys) {
    if (key.fkey && key.fkey.subgraph === subgraphName) {
      return key.fkey.resolver
    }
    if (key.parent && key.parent.fkey && key.parent.fkey.subgraph === subgraphName) {
      return key.parent.fkey.resolver
    }
    if (key.parent && key.parent.many && key.parent.many.subgraph === subgraphName) {
      return key.parent.many.resolver
    }
  }

  return entity.resolver
}

// TODO merge more query parts, for example args values
function mergeQueries (currentQuery, query) {
  // no worries, fields will be filtered later on building
  currentQuery.query.selection = currentQuery.query.selection.concat(query.query.selection)
  // the deferred queries collected for `query` have it as their parent, and get its result of the
  // query it is merged into
  query.mergedInto = currentQuery
  return currentQuery
}

function setEntityFKey (fkeys, fkey) {
  const index = `${fkey.type}.${fkey.field}`
  fkeys.set(index, fkey)
}

function setEntityMany (manys, many) {
  const index = `${many.type}.${many.field || many.pkey}`
  manys.set(index, many)
}

module.exports = { Composer }
