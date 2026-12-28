'use strict'

const assert = require('node:assert')
const { test } = require('node:test')
const { createClient } = require('graphql-ws')
const { WebSocket } = require('undici')
const { WebSocket: WsWebSocket, WebSocketServer } = require('ws')

const { compose } = require('../')
const { createGraphqlServices, createComposerService } = require('./helper')
const { subscribeToSubgraph, withoutConnectionHeaders } = require('../lib/subscription')
const { headersOfRawHeaders } = require('../lib/headers')

const TIMEOUT = 5000

function withTimeout (promise, what) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), TIMEOUT)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function deferred () {
  const d = {}
  d.promise = new Promise((resolve, reject) => {
    d.resolve = resolve
    d.reject = reject
  })
  return d
}

// a graphql-ws client of a service that listens, opening its connection with `headers`
function createSubscriptionClient (t, host, { headers = {}, connectionParams } = {}) {
  const client = createClient({
    url: host.replace('http', 'ws') + '/graphql',
    lazy: true,
    retryAttempts: 0,
    connectionParams,
    webSocketImpl: class extends WebSocket {
      constructor (url, protocols) {
        super(url, { protocols, headers })
      }
    }
  })
  t.after(() => client.dispose())
  return client
}

// the first `count` results of a subscription
async function take (events, count) {
  const results = []
  for await (const result of events) {
    results.push(result)
    if (results.length === count) { break }
  }
  return results
}

// a subgraph that speaks the graphql-transport-ws protocol as the test says, `onMessage` called with
// the messages the composer sends and the socket they come in by
async function protocolSubgraph (t, onMessage) {
  const server = new WebSocketServer({ port: 0, handleProtocols: () => 'graphql-transport-ws' })
  const subgraph = { sockets: [], messages: [] }
  server.on('connection', (socket) => {
    subgraph.sockets.push(socket)
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      subgraph.messages.push(message)
      onMessage(message, socket, subgraph)
    })
  })
  await new Promise(resolve => server.on('listening', resolve))
  t.after(() => {
    for (const socket of server.clients) { socket.terminate() }
    server.close()
  })
  subgraph.url = `ws://127.0.0.1:${server.address().port}/graphql`
  return subgraph
}

// the composer service of a subgraph reached at `subscriptionUrl`, and a client of it
async function composedProtocolSubgraph (t, subgraph, options = {}) {
  const { service } = await createComposerService(t, {
    compose,
    options: {
      subscriptions: true,
      ...options,
      subgraphs: [{
        name: 'events',
        sdl: eventsSchema,
        server: { host: 'http://127.0.0.1:1', subscriptionUrl: subgraph.url }
      }]
    },
    mercurius: { subscription: true }
  })
  return createSubscriptionClient(t, await service.listen())
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function ack (message, socket) {
  if (message.type === 'connection_init') { socket.send(JSON.stringify({ type: 'connection_ack' })) }
}

const eventsSchema = `
  type Event {
    id: ID!
    name: String
  }

  type Query {
    ping: String
  }

  type Subscription {
    onEvent(topic: String!): Event!
    counter: Int
  }
`

// a subgraph that publishes the events of the topic a subscription asks for
function eventsSubgraph ({ name = 'events', onSubscribe, schema = eventsSchema } = {}) {
  const subscribed = deferred()
  return {
    name,
    subscribed,
    mercurius: {
      schema,
      subscription: true,
      resolvers: {
        Query: { ping: () => 'pong' },
        Subscription: {
          onEvent: {
            subscribe: async (_, { topic }, context) => {
              onSubscribe?.({ topic, context })
              const events = await context.pubsub.subscribe(`EVENT.${topic}`)
              subscribed.resolve()
              return events
            }
          },
          counter: {
            subscribe: async (_, args, context) => {
              const events = await context.pubsub.subscribe('COUNTER')
              subscribed.resolve()
              return events
            }
          }
        }
      }
    },
    listen: true
  }
}

async function composedServices (t, configs, { configure, mercurius, ...options } = {}) {
  const services = await createGraphqlServices(t, configs)
  const { composer, service } = await createComposerService(t, {
    compose,
    configure,
    options: {
      subscriptions: true,
      ...options,
      subgraphs: services.map(s => ({
        name: s.name,
        server: { host: s.host },
        ...options.subgraphs?.[s.name]
      }))
    },
    mercurius: (composer) => ({ subscription: true, ...mercurius?.(composer) })
  })
  const host = await service.listen()
  return { services, composer, service, host }
}

test.describe('subscriptions', () => {
  test('should not compose the Subscription type of the subgraphs unless the option is set', async (t) => {
    const services = await createGraphqlServices(t, [eventsSubgraph()])
    const options = { subgraphs: [{ name: 'events', server: { host: services[0].host } }] }

    const off = await compose(options)
    assert.strictEqual(off.toSchema().__schema.subscriptionType, undefined)
    assert.strictEqual(off.resolvers.Subscription, undefined)
    assert.deepStrictEqual(Array.from(off.subscriptionSubgraphs), [])
    // and nothing of it is in the schema, whichever the root types of the subgraph are named
    assert.strictEqual(off.types.Subscription, undefined)
    assert.doesNotMatch(off.toSdl(), /Subscription/)
    assert.match(off.toSdl(), /type Query/)

    const on = await compose({ ...options, subscriptions: true })
    assert.deepStrictEqual(on.toSchema().__schema.subscriptionType, { name: 'Subscription' })
    assert.deepStrictEqual(Object.keys(on.resolvers.Subscription), ['onEvent', 'counter'])
    assert.deepStrictEqual(Array.from(on.subscriptionSubgraphs), ['events'])
    assert.match(on.toSdl(), /type Subscription \{\n {2}onEvent\(topic: String!\): Event!\n {2}counter: Int\n\}/)
  })

  test('should leave a Subscription type of another name out too unless the option is set', async (t) => {
    const services = await createGraphqlServices(t, [{
      name: 'events',
      mercurius: { schema: 'schema { query: Query subscription: Events } type Query { ping: String } type Events { tick: Int }', subscription: true },
      listen: true
    }])

    const composer = await compose({ subgraphs: [{ name: 'events', server: { host: services[0].host } }] })

    assert.doesNotMatch(composer.toSdl(), /Events|tick/)
    assert.strictEqual(composer.toSchema().__schema.subscriptionType, undefined)
  })

  test('should merge the Subscription types of more than one subgraph', async (t) => {
    const services = await createGraphqlServices(t, [
      eventsSubgraph(),
      {
        name: 'clock',
        mercurius: {
          schema: 'type Query { time: String } type Subscription { tick: Int }',
          subscription: true,
          resolvers: { Query: { time: () => 'now' } }
        },
        listen: true
      }
    ])

    const composer = await compose({
      subscriptions: true,
      subgraphs: services.map(s => ({ name: s.name, server: { host: s.host } }))
    })

    assert.match(composer.toSdl(), /type Subscription \{\n {2}onEvent\(topic: String!\): Event!\n {2}counter: Int\n {2}tick: Int\n\}/)
    assert.deepStrictEqual(Array.from(composer.subscriptionSubgraphs), ['events', 'clock'])
  })

  test('should name the Subscription type of the supergraph', async (t) => {
    const services = await createGraphqlServices(t, [{
      name: 'events',
      mercurius: { schema: 'schema { query: Query subscription: Events } type Query { ping: String } type Events { tick: Int }', subscription: true },
      listen: true
    }])

    const composer = await compose({
      subscriptions: true,
      subscriptionTypeName: 'Events',
      subgraphs: [{ name: 'events', server: { host: services[0].host } }]
    })

    assert.deepStrictEqual(composer.toSchema().__schema.subscriptionType, { name: 'Events' })
  })

  test('should name the Subscription type of a subgraph by the option, whatever the subgraph calls it', async (t) => {
    const clock = {
      name: 'clock',
      mercurius: {
        schema: 'schema { query: Query subscription: Ticks } type Query { time: String } type Ticks { tick: Int }',
        subscription: true,
        resolvers: { Query: { time: () => 'now' }, Ticks: { tick: { subscribe: (_, args, context) => context.pubsub.subscribe('TICK') } } }
      },
      listen: true
    }
    const events = eventsSubgraph()
    const services = await createGraphqlServices(t, [events, clock])
    const subgraphs = services.map(s => ({ name: s.name, server: { host: s.host } }))

    for (const subscriptionTypeName of [undefined, 'Events']) {
      const composer = await compose({ subscriptions: true, subscriptionTypeName, subgraphs })
      const name = subscriptionTypeName ?? 'Subscription'

      assert.deepStrictEqual(composer.toSchema().__schema.subscriptionType, { name })
      assert.deepStrictEqual(Object.keys(composer.resolvers[name]), ['onEvent', 'counter', 'tick'])
      assert.strictEqual(composer.resolvers.Ticks, undefined)
      assert.match(composer.toSdl(), new RegExp(`type ${name} \\{\\n {2}onEvent\\(topic: String!\\): Event!\\n {2}counter: Int\\n {2}tick: Int\\n\\}`))
      assert.doesNotMatch(composer.toSdl(), /type Ticks/)
    }
  })

  test('should subscribe to a subgraph through the Subscription type the option names', async (t) => {
    const { services, host } = await composedServices(t, [eventsSubgraph()], { subscriptionTypeName: 'Events' })
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { counter }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 7 } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { counter: 7 } }])
  })

  test('should subscribe to a root field of any scalar or enum type, wrapped or not', async (t) => {
    const values = { count: 1, countNonNull: 2, counts: [3, 4], status: 'UP', statusNonNull: 'DOWN' }
    const { services, host } = await composedServices(t, [{
      name: 'kinds',
      mercurius: {
        schema: `
          enum Status { UP DOWN }
          type Query { ping: String }
          type Subscription { count: Int countNonNull: Int! counts: [Int] status: Status statusNonNull: Status! }`,
        subscription: true,
        resolvers: {
          Subscription: Object.fromEntries(Object.keys(values).map(name =>
            [name, { subscribe: (_, args, context) => context.pubsub.subscribe(name) }]))
        }
      },
      listen: true
    }])

    for (const name of Object.keys(values)) {
      const client = createSubscriptionClient(t, host)
      const received = take(client.iterate({ query: `subscription { ${name} }` }), 1)
      // the subscription is made when the client has been answered, publish until it is
      const publisher = setInterval(() => services[0].service.graphql.pubsub.publish({ topic: name, payload: { [name]: values[name] } }), 20)
      try {
        assert.deepStrictEqual(await withTimeout(received, name), [{ data: { [name]: values[name] } }])
      } finally {
        clearInterval(publisher)
      }
    }
  })

  test('should pass the events of a subscription of a subgraph through', async (t) => {
    const { services, host } = await composedServices(t, [eventsSubgraph()])
    const client = createSubscriptionClient(t, host)

    const events = client.iterate({
      query: 'subscription OnEvent ($topic: String!) { onEvent(topic: $topic) { id name } }',
      variables: { topic: 'books' }
    })
    const received = take(events, 2)

    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.books', payload: { onEvent: { id: '1', name: 'first' } } })
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.other', payload: { onEvent: { id: '9', name: 'not this topic' } } })
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.books', payload: { onEvent: { id: '2', name: 'second' } } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [
      { data: { onEvent: { id: '1', name: 'first' } } },
      { data: { onEvent: { id: '2', name: 'second' } } }
    ])
  })

  test('should plan a subscription once, when nothing of another subgraph is asked for each event', async (t) => {
    const { services, composer, host } = await composedServices(t, [eventsSubgraph()])
    const planned = []
    const collectQueries = composer.collectQueries
    composer.collectQueries = function (...args) {
      planned.push(args[0].fieldSrc.name)
      return collectQueries.apply(this, args)
    }
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { counter }' }), 3)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    for (const counter of [1, 2, 3]) {
      services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter } })
    }

    assert.deepStrictEqual(await withTimeout(received, 'events'), [1, 2, 3].map(counter => ({ data: { counter } })))
    // when it was subscribed to, and for no event
    assert.deepStrictEqual(planned, ['counter'])
  })

  test('should compute the types and the fields of a subgraph once', async (t) => {
    const services = await createGraphqlServices(t, [eventsSubgraph()])
    const composer = await compose({ subscriptions: true, subgraphs: [{ name: 'events', server: { host: services[0].host } }] })

    assert.strictEqual(composer.getTypes('events'), composer.getTypes('events'))
    assert.strictEqual(composer.getFields('events'), composer.getFields('events'))
    assert.ok(composer.getFields('events')['Subscription.counter'])

    // until a type or a field is added
    const types = composer.getTypes('events')
    const fields = composer.getFields('events')
    composer.addType('Extra', 'events', { name: 'Extra', kind: 'OBJECT', fields: [] })
    composer.addField('Extra', { name: 'extra', type: { kind: 'SCALAR', name: 'String' } }, 'events', composer.types.Extra.events)
    assert.notStrictEqual(composer.getTypes('events'), types)
    assert.notStrictEqual(composer.getFields('events'), fields)
    assert.ok(composer.getTypes('events').Extra)
    assert.ok(composer.getFields('events')['Extra.extra'])
  })

  test('should send the subscription to the subgraph with the arguments and the selection of the client', async (t) => {
    const calls = []
    const { services, host } = await composedServices(t, [eventsSubgraph({ onSubscribe: ({ topic }) => calls.push(topic) })])
    const client = createSubscriptionClient(t, host)

    const events = client.iterate({ query: 'subscription { renamed: onEvent(topic: "poems") { name } }' })
    const received = take(events, 1)

    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({
      topic: 'EVENT.poems',
      payload: { onEvent: { id: '1', name: 'haiku' } }
    })

    // the alias is the client's, the subgraph is asked of the field
    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { renamed: { name: 'haiku' } } }])
    assert.deepStrictEqual(calls, ['poems'])
  })

  test('should subscribe to a field of a scalar type', async (t) => {
    const { services, host } = await composedServices(t, [eventsSubgraph()])
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { counter }' }), 2)

    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 1 } })
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 2 } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [
      { data: { counter: 1 } },
      { data: { counter: 2 } }
    ])
  })

  test('should still resolve queries of the subgraphs over HTTP', async (t) => {
    const { host } = await composedServices(t, [eventsSubgraph()])

    const response = await fetch(`${host}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ ping }' })
    })
    assert.deepStrictEqual(await response.json(), { data: { ping: 'pong' } })
  })

  test('should send the headers of the request of the client to the subgraph', async (t) => {
    const seen = []
    const { services, host } = await composedServices(t, [eventsSubgraph({
      onSubscribe: ({ context }) => seen.push(context.request.headers)
    })])
    const client = createSubscriptionClient(t, host, {
      headers: { 'x-principal': 'user:alice', authorization: 'Bearer token', cookie: 'access_token=abc' }
    })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    await withTimeout(received, 'events')

    assert.strictEqual(seen.length, 1)
    assert.strictEqual(seen[0]['x-principal'], 'user:alice')
    assert.strictEqual(seen[0].authorization, 'Bearer token')
    assert.strictEqual(seen[0].cookie, 'access_token=abc')
    // the handshake is the composer's own, not the client's
    assert.strictEqual(seen[0].host, services[0].host.replace('http://', ''))
    assert.strictEqual(seen[0].upgrade.toLowerCase(), 'websocket')
    assert.strictEqual(seen[0]['sec-websocket-protocol'], 'graphql-transport-ws')
  })

  test('should log the headers of a subscription without the credentials of the client', async (t) => {
    const logged = []
    const logger = { trace () {}, info () {}, warn () {}, error () {}, fatal () {}, child () { return logger }, debug (entry, message) { logged.push({ entry, message }) } }
    const { services, host } = await composedServices(t, [eventsSubgraph()], { logger })
    const client = createSubscriptionClient(t, host, {
      headers: { 'x-principal': 'user:alice', authorization: 'Bearer token', cookie: 'access_token=abc' }
    })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    await withTimeout(received, 'events')

    const [run] = logged.filter(({ message }) => message === 'run subgraph subscription')
    assert.strictEqual(run.entry.headers['x-principal'], 'user:alice')
    assert.strictEqual(run.entry.headers.cookie, undefined)
    assert.strictEqual(run.entry.headers.authorization, undefined)
  })

  test('should send only the headers of the upgrade request of the client to the subgraph', async (t) => {
    const seen = []
    const { services, host } = await composedServices(t, [eventsSubgraph({
      onSubscribe: ({ context }) => seen.push(context.request.headers)
    })])
    const client = createSubscriptionClient(t, host, {
      headers: { 'x-principal': 'user:alice' },
      // what Mercurius adds to the headers of the request, that is not a header of it
      connectionParams: { 'x-principal': 'user:admin', 'X-Principal': 'user:admin', 'x-role': 'admin' }
    })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    await withTimeout(received, 'events')

    assert.strictEqual(seen.length, 1)
    assert.strictEqual(seen[0]['x-principal'], 'user:alice')
    assert.strictEqual(seen[0]['x-role'], undefined)
  })

  test('should not set a header of the subgraph from the connection params of the client', async (t) => {
    const seen = []
    const { services, host } = await composedServices(t, [eventsSubgraph({
      onSubscribe: ({ context }) => seen.push(context.request.headers['x-principal'])
    })])
    // the upgrade request has no x-principal
    const client = createSubscriptionClient(t, host, { connectionParams: { 'x-principal': 'user:admin' } })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    await withTimeout(received, 'events')

    assert.deepStrictEqual(seen, [undefined])
  })

  // the server gives the composer the headers of each connection, as its hooks left them
  const withHeadersContext = (composer) => ({
    subscription: { context: (socket, request) => composer.subscriptionContext(socket, request) }
  })

  // a header of the caller that a hook of the server sets, as of the one it verified, replacing what the client sent
  const verifyPrincipal = (service) => {
    service.addHook('onRequest', async (request) => { request.headers['x-principal'] = 'user:verified' })
  }

  async function subscribedHeaders (t, { configure, headers, connectionParams }) {
    const seen = []
    const { services, host } = await composedServices(t, [eventsSubgraph({
      onSubscribe: ({ context }) => seen.push(context.request.headers)
    })], { configure, mercurius: withHeadersContext })
    const client = createSubscriptionClient(t, host, { headers, connectionParams })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    await withTimeout(received, 'events')

    assert.strictEqual(seen.length, 1)
    return seen[0]
  }

  test('should send a header that a hook of the server sets on the upgrade request to the subgraph', async (t) => {
    // the client sends no x-principal
    const seen = await subscribedHeaders(t, { configure: verifyPrincipal })

    assert.strictEqual(seen['x-principal'], 'user:verified')
  })

  test('should send a header that a hook of the server replaces as it left it to the subgraph', async (t) => {
    const seen = await subscribedHeaders(t, { configure: verifyPrincipal, headers: { 'x-principal': 'user:admin' } })

    assert.strictEqual(seen['x-principal'], 'user:verified')
  })

  test('should not send a header that a hook of the server removes to the subgraph', async (t) => {
    const seen = await subscribedHeaders(t, {
      configure: (service) => service.addHook('onRequest', async (request) => { delete request.headers['x-principal'] }),
      headers: { 'x-principal': 'user:admin' }
    })

    assert.strictEqual(seen['x-principal'], undefined)
  })

  test('should not send the connection params of the client as headers to the subgraph, whatever the hooks set', async (t) => {
    const seen = await subscribedHeaders(t, {
      configure: verifyPrincipal,
      headers: { 'x-trace': 'one' },
      // Mercurius adds what is not set yet of these to the headers of the request, as the client subscribes
      connectionParams: { 'x-principal': 'user:admin', 'X-Principal': 'user:admin', 'x-role': 'admin', 'x-trace': 'two' }
    })

    assert.strictEqual(seen['x-principal'], 'user:verified')
    assert.strictEqual(seen['x-trace'], 'one')
    assert.strictEqual(seen['x-role'], undefined)
  })

  test('should not send a connection param of the client as a header that no hook sets to the subgraph', async (t) => {
    // the server does not set x-principal for this caller, so it is not set on the request yet when the client subscribes
    const seen = await subscribedHeaders(t, { connectionParams: { 'x-principal': 'user:admin' } })

    assert.strictEqual(seen['x-principal'], undefined)
  })

  test('should send the headers of the connection with the queries for the entities of an event', async (t) => {
    const seen = []
    const bookAdded = deferred()
    const argsAdapter = (partialResults) => ({ ids: partialResults.map(r => r.id) })
    const services = await createGraphqlServices(t, [
      {
        name: 'books',
        mercurius: {
          schema: 'type Book { id: ID! title: String } type Query { getBooksByIds(ids: [ID]!): [Book]! } type Subscription { bookAdded: Book }',
          subscription: true,
          resolvers: {
            Query: { getBooksByIds: (_, { ids }) => ids.map(id => ({ id, title: 'The first' })) },
            Subscription: {
              bookAdded: { subscribe: async (_, args, context) => { const events = await context.pubsub.subscribe('BOOK_ADDED'); bookAdded.resolve(); return events } }
            }
          }
        },
        listen: true
      },
      {
        name: 'reviews',
        mercurius: {
          schema: 'type Review { id: ID! rating: Int! } type Book { id: ID! reviews: [Review]! } type Query { getReviewBookByIds(ids: [ID]!): [Book]! }',
          resolvers: {
            Query: {
              getReviewBookByIds: (_, { ids }, context) => {
                seen.push(context.reply.request.headers)
                return ids.map(id => ({ id, reviews: [{ id: 'r1', rating: 5 }] }))
              }
            }
          }
        },
        listen: true
      }
    ])
    const entities = {
      books: { Book: { pkey: 'id', resolver: { name: 'getBooksByIds', argsAdapter } } },
      reviews: { Book: { pkey: 'id', resolver: { name: 'getReviewBookByIds', argsAdapter } } }
    }
    const { service } = await createComposerService(t, {
      compose,
      configure: verifyPrincipal,
      options: { subscriptions: true, subgraphs: services.map(s => ({ name: s.name, server: { host: s.host }, entities: entities[s.name] })) },
      mercurius: withHeadersContext
    })
    const host = await service.listen()
    const client = createSubscriptionClient(t, host, {
      headers: { 'x-principal': 'user:admin' },
      connectionParams: { 'x-principal': 'user:admin', 'x-role': 'admin' }
    })

    const received = take(client.iterate({ query: 'subscription { bookAdded { id reviews { rating } } }' }), 1)
    await withTimeout(bookAdded.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'BOOK_ADDED', payload: { bookAdded: { id: '1' } } })
    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { bookAdded: { id: '1', reviews: [{ rating: 5 }] } } }])

    assert.strictEqual(seen.length, 1)
    assert.strictEqual(seen[0]['x-principal'], 'user:verified')
    assert.strictEqual(seen[0]['x-role'], undefined)
  })

  test('should subscribe whatever the connection params of the client are', async (t) => {
    const { services, host } = await composedServices(t, [eventsSubgraph()])
    const client = createSubscriptionClient(t, host, {
      // none of these is a legal header
      connectionParams: { 'bad header': 'x', 'x-ok': 'line1\nline2', displayName: 'Zoë ☃' }
    })

    const received = take(client.iterate({ query: 'subscription { onEvent(topic: "t") { id } }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'EVENT.t', payload: { onEvent: { id: '1' } } })
    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { onEvent: { id: '1' } } }])
  })

  test('should answer a subscription of a subgraph with a URL that is not a WebSocket URL with an error', async (t) => {
    for (const subscriptionUrl of [() => undefined, 'subgraph.internal:4000/graphql', 'http://subgraph.internal/graphql']) {
      const { host } = await composedServices(t, [eventsSubgraph()], {
        subgraphs: { events: { sdl: eventsSchema, server: { host: 'http://127.0.0.1:1', subscriptionUrl } } }
      })
      const client = createSubscriptionClient(t, host)

      await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
        assert.match(errors[0].message, /The subscription URL of subgraph 'events' is not a/)
        return true
      })
    }
  })

  test('should refuse to subscribe with headers that are not legal', () => {
    for (const headers of [{ 'bad header': 'x' }, { 'x-ok': 'line1\nline2' }, { displayName: 'Zoë ☃' }]) {
      assert.throws(
        () => subscribeToSubgraph({ subgraphName: 'events', url: 'ws://127.0.0.1:1/graphql', headers, query: 'subscription { counter }' }),
        /headers of the subscription to subgraph 'events' are not legal/
      )
    }
  })

  test('should read the headers of a request as they were received', () => {
    assert.deepStrictEqual(headersOfRawHeaders([
      'Host', 'gateway.example.com',
      'X-Principal', 'user:alice',
      'Cookie', 'a=1',
      'cookie', 'b=2',
      'X-Many', 'one',
      'x-many', 'two'
    ]), {
      host: 'gateway.example.com',
      'x-principal': 'user:alice',
      cookie: 'a=1; b=2',
      'x-many': 'one, two'
    })
  })

  test('should not send the handshake headers of the client to the subgraph', () => {
    assert.deepStrictEqual(withoutConnectionHeaders({
      host: 'gateway.example.com',
      connection: 'Upgrade',
      upgrade: 'websocket',
      'content-type': 'application/json',
      'content-length': '12',
      'Sec-WebSocket-Key': 'key',
      'sec-websocket-version': '13',
      'sec-websocket-protocol': 'graphql-transport-ws',
      'transfer-encoding': 'chunked',
      'x-principal': 'user:alice',
      origin: 'https://example.com'
    }), {
      'x-principal': 'user:alice',
      origin: 'https://example.com'
    })
  })

  test('should close the subscription to the subgraph when the client unsubscribes', async (t) => {
    const closed = deferred()
    const subscribed = deferred()
    const { host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: eventsSchema,
        subscription: true,
        resolvers: {
          Subscription: {
            counter: {
              subscribe: async () => {
                subscribed.resolve()
                return {
                  [Symbol.asyncIterator] () { return this },
                  next: () => new Promise(() => {}),
                  return: async () => {
                    closed.resolve()
                    return { done: true, value: undefined }
                  }
                }
              }
            }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    const events = client.iterate({ query: 'subscription { counter }' })
    // no event is published: the iterator is closed while it waits for the next one
    const pending = events.next()
    await withTimeout(subscribed.promise, 'subscribed')

    await events.return()
    await withTimeout(closed.promise, 'closed')
    await pending
  })

  test('should close the subscription to the subgraph when the client disconnects', async (t) => {
    const closed = deferred()
    const subscribed = deferred()
    const { host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: eventsSchema,
        subscription: true,
        resolvers: {
          Subscription: {
            counter: {
              subscribe: async () => {
                subscribed.resolve()
                return {
                  [Symbol.asyncIterator] () { return this },
                  next: () => new Promise(() => {}),
                  return: async () => {
                    closed.resolve()
                    return { done: true, value: undefined }
                  }
                }
              }
            }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    client.iterate({ query: 'subscription { counter }' }).next().catch(() => {})
    await withTimeout(subscribed.promise, 'subscribed')

    await client.dispose()
    await withTimeout(closed.promise, 'closed')
  })

  test('should fail only the event of a subscription that the subgraph answers with errors', async (t) => {
    const { GraphQLError } = require('graphql')
    const subscribed = deferred()
    const { services, host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: 'type Event { id: ID! name: String } type Query { ping: String } type Subscription { onEvent: Event }',
        subscription: true,
        resolvers: {
          Event: {
            name: (event) => {
              if (event.id === '2') { throw new GraphQLError('the name of 2 is broken', { extensions: { code: 'BROKEN' } }) }
              return event.name
            }
          },
          Subscription: {
            onEvent: { subscribe: async (_, args, context) => { const events = await context.pubsub.subscribe('EVENT'); subscribed.resolve(); return events } }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { onEvent { id name } }' }), 3)
    await withTimeout(subscribed.promise, 'subscribed')
    for (const id of ['1', '2', '3']) {
      services[0].service.graphql.pubsub.publish({ topic: 'EVENT', payload: { onEvent: { id, name: 'name ' + id } } })
    }
    const results = await withTimeout(received, 'events')

    assert.strictEqual(results.length, 3)
    assert.deepStrictEqual(results[0], { data: { onEvent: { id: '1', name: 'name 1' } } })
    assert.deepStrictEqual(results[1].data, { onEvent: { id: '2', name: null } })
    assert.strictEqual(results[1].errors.length, 1)
    assert.strictEqual(results[1].errors[0].message, 'the name of 2 is broken')
    assert.deepStrictEqual(results[1].errors[0].path, ['onEvent', 'name'])
    assert.deepStrictEqual(results[1].errors[0].extensions, { code: 'BROKEN' })
    assert.deepStrictEqual(results[2], { data: { onEvent: { id: '3', name: 'name 3' } } })
  })

  test('should fail only the event of a subscription whose root field the subgraph fails', async (t) => {
    const subscribed = deferred()
    const { services, host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: 'type Event { id: ID! } type Query { ping: String } type Subscription { last: Event }',
        subscription: true,
        resolvers: {
          Subscription: {
            last: {
              subscribe: async (_, args, context) => { const events = await context.pubsub.subscribe('LAST'); subscribed.resolve(); return events },
              resolve: (event) => { if (event.last.id === '2') { throw new Error('the last of 2 is broken') } return event.last }
            }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { last { id } }' }), 3)
    await withTimeout(subscribed.promise, 'subscribed')
    for (const id of ['1', '2', '3']) {
      services[0].service.graphql.pubsub.publish({ topic: 'LAST', payload: { last: { id } } })
    }
    const results = await withTimeout(received, 'events')

    assert.deepStrictEqual(results[0], { data: { last: { id: '1' } } })
    assert.deepStrictEqual(results[1].data, { last: null })
    assert.strictEqual(results[1].errors[0].message, 'the last of 2 is broken')
    assert.deepStrictEqual(results[1].errors[0].path, ['last'])
    assert.deepStrictEqual(results[2], { data: { last: { id: '3' } } })
  })

  test('should end the subscription of the client with the error of the subgraph', async (t) => {
    const { services, host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: eventsSchema,
        subscription: true,
        resolvers: {
          Subscription: {
            counter: {
              subscribe: async function * () {
                yield { counter: 1 }
                throw new Error('the counter broke')
              }
            }
          }
        }
      },
      listen: true
    }])
    assert.ok(services)
    const client = createSubscriptionClient(t, host)

    const results = []
    await assert.rejects(async () => {
      for await (const result of client.iterate({ query: 'subscription { counter }' })) {
        results.push(result)
      }
    }, (errors) => {
      assert.match(errors[0].message, /the counter broke/)
      return true
    })
    assert.deepStrictEqual(results, [{ data: { counter: 1 } }])
  })

  test('should end the subscription of the client when the subgraph completes it', async (t) => {
    const { host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: eventsSchema,
        subscription: true,
        resolvers: {
          Subscription: {
            counter: {
              subscribe: async function * () {
                yield { counter: 1 }
                yield { counter: 2 }
              }
            }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    const results = []
    for await (const result of client.iterate({ query: 'subscription { counter }' })) {
      results.push(result)
    }
    assert.deepStrictEqual(results, [{ data: { counter: 1 } }, { data: { counter: 2 } }])
  })

  test('should end the subscription of the client when the subgraph closes the connection', async (t) => {
    const { services, host } = await composedServices(t, [eventsSubgraph()])
    const client = createSubscriptionClient(t, host)

    const events = client.iterate({ query: 'subscription { counter }' })
    const first = events.next()
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 1 } })
    assert.deepStrictEqual((await withTimeout(first, 'first event')).value, { data: { counter: 1 } })

    // the sockets of the subgraph are closed as its server is
    const next = events.next()
    await services[0].service.close()

    await assert.rejects(withTimeout(next, 'the end of the subscription'), (errors) => {
      assert.match(errors[0].message, /subscription to subgraph 'events' was closed/)
      return true
    })
  })

  test('should end the subscription of the client when the subgraph closes the connection normally', async (t) => {
    const subgraph = await protocolSubgraph(t, (message, socket) => {
      ack(message, socket)
      if (message.type === 'subscribe') { setTimeout(() => socket.close(1000, 'bye'), 20) }
    })
    const client = await composedProtocolSubgraph(t, subgraph)

    await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
      assert.match(errors[0].message, /subscription to subgraph 'events' was closed \(code 1000\) bye/)
      return true
    })

    // and it is not subscribed again
    await sleep(200)
    assert.strictEqual(subgraph.sockets.length, 1)
    assert.strictEqual(subgraph.messages.filter(m => m.type === 'subscribe').length, 1)
  })

  test('should end the subscription when the events wait for its subscriber more than the queue holds', async (t) => {
    const subgraph = await protocolSubgraph(t, (message, socket) => {
      ack(message, socket)
      if (message.type === 'subscribe') {
        for (let counter = 1; counter <= 10; counter++) {
          socket.send(JSON.stringify({ id: message.id, type: 'next', payload: { data: { counter } } }))
        }
      }
    })
    // the iterator is not taken from until the subgraph has published
    const events = subscribeToSubgraph({
      subgraphName: 'events',
      url: subgraph.url,
      headers: {},
      query: 'subscription { counter }',
      queueSize: 3,
      ackTimeout: 1000
    })
    await withTimeout((async () => { while (subgraph.messages.filter(m => m.type === 'subscribe').length === 0) { await sleep(10) } })(), 'subscribed')
    await sleep(200)

    const results = []
    for (let i = 0; i < 3; i++) { results.push(await events.next()) }
    assert.deepStrictEqual(results, [1, 2, 3].map(counter => ({ done: false, value: { data: { counter }, errors: undefined } })))
    await assert.rejects(events.next(), /subscriber of the subscription to subgraph 'events' is too slow: more than 3 events/)
    assert.deepStrictEqual(await events.next(), { done: true, value: undefined })

    // the connection to the subgraph is closed with it
    await withTimeout((async () => { while (subgraph.sockets[0].readyState !== subgraph.sockets[0].CLOSED) { await sleep(10) } })(), 'closed')
  })

  test('should reject an invalid size of the queue of a subscription', async () => {
    for (const subscriptionQueueSize of [0, -1, 1.5, '10']) {
      await assert.rejects(compose({ subscriptionQueueSize }), /subscriptionQueueSize must be a positive integer/)
    }
  })

  test('should end the subscription of the client when the subgraph does not acknowledge the connection', async (t) => {
    const subgraph = await protocolSubgraph(t, () => {})
    const client = await composedProtocolSubgraph(t, subgraph, { subscriptionAckTimeout: 100 })

    await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
      assert.match(errors[0].message, /subscription to subgraph 'events' was closed \(code 4504\) Connection acknowledgement timeout/)
      return true
    })
    assert.deepStrictEqual(subgraph.messages.map(m => m.type), ['connection_init'])
  })

  test('should close the connection to a subgraph that did not acknowledge it when the client unsubscribes', async (t) => {
    const subgraph = await protocolSubgraph(t, () => {})
    const client = await composedProtocolSubgraph(t, subgraph, { subscriptionAckTimeout: 60000 })

    const events = client.iterate({ query: 'subscription { counter }' })
    const pending = events.next()
    await withTimeout((async () => { while (subgraph.messages.length === 0) { await sleep(10) } })(), 'connection_init')
    const closed = new Promise(resolve => subgraph.sockets[0].on('close', resolve))

    await events.return()
    assert.strictEqual(await withTimeout(closed, 'the connection to the subgraph is closed'), 4499)
    await pending
  })

  test('should reject an invalid timeout of the acknowledgement of a subscription', async () => {
    for (const subscriptionAckTimeout of [0, -1, 1.5, '10']) {
      await assert.rejects(compose({ subscriptionAckTimeout }), /subscriptionAckTimeout must be a positive integer/)
    }
  })

  test('should end the subscription of the client when the subgraph is not reachable', async (t) => {
    const { host } = await composedServices(t, [eventsSubgraph()], {
      subgraphs: {
        events: {
          // the schema is known, the subgraph is not there to subscribe to
          sdl: eventsSchema,
          server: { host: 'http://127.0.0.1:1' }
        }
      }
    })
    const client = createSubscriptionClient(t, host)

    await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
      assert.match(errors[0].message, /subscription to subgraph 'events' could not be opened/)
      return true
    })
  })

  test('should end the subscription of the client when the subgraph refuses the connection', async (t) => {
    const subgraph = eventsSubgraph()
    subgraph.mercurius.subscription = { verifyClient: (info, next) => next(false, 401, 'Unauthorized') }
    const { host } = await composedServices(t, [subgraph])
    const client = createSubscriptionClient(t, host)

    await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
      assert.match(errors[0].message, /subscription to subgraph 'events' could not be opened/)
      return true
    })
  })

  test('should open the subscription at the URL the server option gives', async (t) => {
    const urls = []
    const subgraph = eventsSubgraph()
    const { services } = await composedServices(t, [subgraph])
    const wsUrl = services[0].host.replace('http', 'ws') + '/graphql'
    const { service: gateway } = await createComposerService(t, {
      compose,
      options: {
        subscriptions: true,
        subgraphs: [{
          name: 'events',
          // the host is not where the subgraph is reached over WebSocket
          server: { host: 'http://127.0.0.1:1', subscriptionUrl: () => { urls.push(wsUrl); return wsUrl } },
          sdl: 'type Query { ping: String } type Subscription { counter: Int }'
        }]
      },
      mercurius: { subscription: true }
    })
    const gatewayHost = await gateway.listen()
    const client = createSubscriptionClient(t, gatewayHost)

    const received = take(client.iterate({ query: 'subscription { counter }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 7 } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { counter: 7 } }])
    assert.deepStrictEqual(urls, [wsUrl])
  })

  test('should open the subscription at the URL the server option gives as a string', async (t) => {
    const { services } = await composedServices(t, [eventsSubgraph()])
    const { service: gateway } = await createComposerService(t, {
      compose,
      options: {
        subscriptions: true,
        subgraphs: [{
          name: 'events',
          server: { host: 'http://127.0.0.1:1', subscriptionUrl: services[0].host.replace('http', 'ws') + '/graphql' },
          sdl: eventsSchema
        }]
      },
      mercurius: { subscription: true }
    })
    const client = createSubscriptionClient(t, await gateway.listen())

    const received = take(client.iterate({ query: 'subscription { counter }' }), 1)
    await withTimeout(services[0].config.subscribed.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter: 7 } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { counter: 7 } }])
  })

  test('should end the subscription to the subgraph of a client that does not read', async (t) => {
    const subscribed = deferred()
    const closed = deferred()
    const { services, host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: 'type Query { ping: String } type Subscription { blob: String }',
        subscription: true,
        resolvers: {
          Subscription: {
            blob: {
              subscribe: async (_, args, context) => {
                const events = (await context.pubsub.subscribe('BLOB'))[Symbol.asyncIterator]()
                subscribed.resolve()
                return {
                  [Symbol.asyncIterator] () { return this },
                  next: () => events.next(),
                  return: async () => {
                    closed.resolve()
                    return events.return()
                  }
                }
              }
            }
          }
        }
      },
      listen: true
    }], { subscriptionQueueSize: 10 })
    const socket = new WsWebSocket(host.replace('http', 'ws') + '/graphql', 'graphql-transport-ws')
    const messages = []
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())))
    await new Promise(resolve => socket.on('open', resolve))
    socket.send(JSON.stringify({ type: 'connection_init' }))
    socket.send(JSON.stringify({ id: '1', type: 'subscribe', payload: { query: 'subscription { blob }' } }))
    await withTimeout(subscribed.promise, 'subscribed')
    await sleep(100)
    // a client that stopped reading: what the composer writes to it is not taken from the socket
    socket._socket.pause()

    const blob = 'x'.repeat(128 * 1024)
    const publishing = { done: false }
    closed.promise.then(() => { publishing.done = true })
    const deadline = Date.now() + 20000
    while (!publishing.done && Date.now() < deadline) {
      for (let i = 0; i < 20; i++) {
        services[0].service.graphql.pubsub.publish({ topic: 'BLOB', payload: { blob } })
      }
      await sleep(10)
    }

    try {
      // the queue is full: the composer ended its subscription to the subgraph
      await withTimeout(closed.promise, 'the subscription to the subgraph is closed')

      // and the client, when it reads again, is told why after the events that were waiting for it
      socket._socket.resume()
      const error = await withTimeout((async () => {
        for (;;) {
          const message = messages.find(m => m.type === 'error')
          if (message) { return message }
          await sleep(10)
        }
      })(), 'the error')
      assert.match(error.payload[0].message, /subscriber of the subscription to subgraph 'events' is too slow: more than 10 events/)
    } finally {
      // a service waits for the client to close its connection
      socket.terminate()
    }
  })

  test('should limit the subscriptions a connection of a client may have at once', async (t) => {
    const { services, composer, host } = await composedServices(t, [eventsSubgraph()], { subscriptionLimit: 2 })
    const client = createSubscriptionClient(t, host)
    const other = createSubscriptionClient(t, host)
    const calls = { subscribes: 0, returns: 0 }
    const runSubscription = composer.runSubscription
    composer.runSubscription = async function (...args) {
      try {
        const events = await runSubscription.apply(this, args)
        return {
          [Symbol.asyncIterator] () { return this },
          next: () => events.next(),
          return: async () => {
            try { return await events.return() } finally { calls.returns++ }
          }
        }
      } finally {
        calls.subscribes++
      }
    }

    const first = client.iterate({ query: 'subscription { counter }' })
    const second = client.iterate({ query: 'subscription { counter }' })
    const firstEvent = first.next()
    const secondEvent = second.next()
    await withTimeout((async () => { while (calls.subscribes < 2) { await sleep(10) } })(), 'subscribed')

    await assert.rejects(withTimeout(take(client.iterate({ query: 'subscription { counter }' }), 1), 'the error'), (errors) => {
      assert.match(errors[0].message, /Cannot subscribe to Subscription\.counter: a connection may have 2 subscriptions at once/)
      return true
    })

    // the limit is of a connection of a client
    const otherEvent = take(other.iterate({ query: 'subscription { counter }' }), 1)

    // and it is room again when a subscription is over
    await second.return()
    await secondEvent
    await withTimeout((async () => { while (calls.returns < 1) { await sleep(10) } })(), 'the end of the subscription')
    const third = take(client.iterate({ query: 'subscription { counter }' }), 1)
    await sleep(100)
    for (const counter of [1, 2]) {
      services[0].service.graphql.pubsub.publish({ topic: 'COUNTER', payload: { counter } })
      await sleep(50)
    }
    assert.deepStrictEqual((await withTimeout(firstEvent, 'the first')).value, { data: { counter: 1 } })
    assert.deepStrictEqual(await withTimeout(third, 'the third'), [{ data: { counter: 1 } }])
    assert.deepStrictEqual(await withTimeout(otherEvent, 'the other'), [{ data: { counter: 1 } }])
  })

  test('should reject an invalid limit of subscriptions', async () => {
    for (const subscriptionLimit of [0, -1, 1.5, '10']) {
      await assert.rejects(compose({ subscriptionLimit }), /subscriptionLimit must be a positive integer/)
    }
  })

  test('should ping the subgraph at the interval the keep alive option gives, and not otherwise', async (t) => {
    for (const [options, pings] of [[{ subscriptionKeepAlive: 30 }, true], [{}, false], [{ subscriptionKeepAlive: 0 }, false]]) {
      const subgraph = await protocolSubgraph(t, ack)
      const client = await composedProtocolSubgraph(t, subgraph, options)

      client.iterate({ query: 'subscription { counter }' }).next().catch(() => {})
      await withTimeout((async () => { while (!subgraph.messages.some(m => m.type === 'subscribe')) { await sleep(10) } })(), 'subscribed')
      await sleep(300)

      assert.strictEqual(subgraph.messages.some(m => m.type === 'ping'), pings)
    }
  })

  test('should reject an invalid interval of the keep alive of a subscription', async () => {
    for (const subscriptionKeepAlive of [-1, 1.5, '10']) {
      await assert.rejects(compose({ subscriptionKeepAlive }), /subscriptionKeepAlive must be a non-negative integer/)
    }
  })

  test('should derive the WebSocket URL of a subgraph of its server', async (t) => {
    const subgraph = eventsSubgraph()
    const { services } = await composedServices(t, [subgraph])
    const { subscriptionUrl } = require('../lib/subscription')

    assert.strictEqual(await subscriptionUrl({ host: services[0].host, graphqlEndpoint: '/graphql' }), services[0].host.replace('http', 'ws') + '/graphql')
    assert.strictEqual(await subscriptionUrl({ host: 'https://subgraph.example.com', graphqlEndpoint: '/api/graphql' }), 'wss://subgraph.example.com/api/graphql')
  })

  test('should reject invalid subscription options', async () => {
    await assert.rejects(compose({ subscriptions: 'yes' }), /subscriptions must be a boolean/)
    await assert.rejects(compose({ subscriptionTypeName: 1 }), /subscriptionTypeName must be a string/)
    await assert.rejects(
      compose({ subgraphs: [{ name: 'events', server: { host: 'http://127.0.0.1:1', subscriptionUrl: 1 } }] }),
      /subgraphs\[events\]\.server\.subscriptionUrl must be a string/
    )
  })

  test('should resolve the fields of an entity of another subgraph for each event', async (t) => {
    const books = {
      1: { id: '1', title: 'The first' },
      2: { id: '2', title: 'The second' }
    }
    const reviews = {
      1: [{ id: 'r1', rating: 5 }],
      2: [{ id: 'r2', rating: 1 }, { id: 'r3', rating: 3 }]
    }
    const bookAdded = deferred()
    const services = await createGraphqlServices(t, [
      {
        name: 'books',
        mercurius: {
          schema: `
            type Book { id: ID! title: String }
            type Query { getBooksByIds(ids: [ID]!): [Book]! }
            type Subscription { bookAdded: Book! }
          `,
          subscription: true,
          resolvers: {
            Query: { getBooksByIds: (_, { ids }) => ids.map(id => books[id]) },
            Subscription: {
              bookAdded: {
                subscribe: async (_, args, context) => {
                  const events = await context.pubsub.subscribe('BOOK_ADDED')
                  bookAdded.resolve()
                  return events
                }
              }
            }
          }
        },
        listen: true
      },
      {
        name: 'reviews',
        mercurius: {
          schema: `
            type Review { id: ID! rating: Int! }
            type Book { id: ID! reviews: [Review]! }
            type Query { getReviewBookByIds(ids: [ID]!): [Book]! }
          `,
          resolvers: {
            Query: { getReviewBookByIds: (_, { ids }) => ids.map(id => ({ id, reviews: reviews[id] })) }
          }
        },
        listen: true
      }
    ])
    const entities = {
      books: {
        Book: {
          pkey: 'id',
          resolver: { name: 'getBooksByIds', argsAdapter: (partialResults) => ({ ids: partialResults.map(r => r.id) }) }
        }
      },
      reviews: {
        Book: {
          pkey: 'id',
          resolver: { name: 'getReviewBookByIds', argsAdapter: (partialResults) => ({ ids: partialResults.map(r => r.id) }) }
        }
      }
    }
    const { service } = await createComposerService(t, {
      compose,
      options: {
        subscriptions: true,
        subgraphs: services.map(s => ({ name: s.name, server: { host: s.host }, entities: entities[s.name] }))
      },
      mercurius: { subscription: true }
    })
    const host = await service.listen()
    const client = createSubscriptionClient(t, host)

    const received = take(client.iterate({ query: 'subscription { bookAdded { id title reviews { rating } } }' }), 2)
    await withTimeout(bookAdded.promise, 'subscribed')
    services[0].service.graphql.pubsub.publish({ topic: 'BOOK_ADDED', payload: { bookAdded: books[1] } })
    services[0].service.graphql.pubsub.publish({ topic: 'BOOK_ADDED', payload: { bookAdded: books[2] } })

    assert.deepStrictEqual(await withTimeout(received, 'events'), [
      { data: { bookAdded: { id: '1', title: 'The first', reviews: [{ rating: 5 }] } } },
      { data: { bookAdded: { id: '2', title: 'The second', reviews: [{ rating: 1 }, { rating: 3 }] } } }
    ])
  })

  test('should resolve a root field that is selected more than once, and the fields a named fragment selects', async (t) => {
    const book = { id: '1', title: 'The first' }
    const bookAdded = deferred()
    const argsAdapter = (partialResults) => ({ ids: partialResults.map(r => r.id) })
    const services = await createGraphqlServices(t, [
      {
        name: 'books',
        mercurius: {
          schema: 'type Book { id: ID! title: String } type Query { getBooksByIds(ids: [ID]!): [Book]! } type Subscription { bookAdded: Book }',
          subscription: true,
          resolvers: {
            Query: { getBooksByIds: (_, { ids }) => ids.map(() => book) },
            Subscription: {
              bookAdded: { subscribe: async (_, args, context) => { const events = await context.pubsub.subscribe('BOOK_ADDED'); bookAdded.resolve(); return events } }
            }
          }
        },
        listen: true
      },
      {
        name: 'reviews',
        mercurius: {
          schema: 'type Review { id: ID! rating: Int! } type Book { id: ID! reviews: [Review]! } type Query { getReviewBookByIds(ids: [ID]!): [Book]! }',
          resolvers: { Query: { getReviewBookByIds: (_, { ids }) => ids.map(id => ({ id, reviews: [{ id: 'r1', rating: 5 }] })) } }
        },
        listen: true
      }
    ])
    const entities = {
      books: { Book: { pkey: 'id', resolver: { name: 'getBooksByIds', argsAdapter } } },
      reviews: { Book: { pkey: 'id', resolver: { name: 'getReviewBookByIds', argsAdapter } } }
    }
    const { service } = await createComposerService(t, {
      compose,
      options: { subscriptions: true, subgraphs: services.map(s => ({ name: s.name, server: { host: s.host }, entities: entities[s.name] })) },
      mercurius: { subscription: true }
    })
    const host = await service.listen()

    for (const [query, data] of [
      ['subscription { bookAdded { title reviews { rating } } }', { title: 'The first', reviews: [{ rating: 5 }] }],
      ['subscription { bookAdded { id title } bookAdded { reviews { rating } } }', { id: '1', title: 'The first', reviews: [{ rating: 5 }] }],
      ['subscription { bookAdded { ...F } } fragment F on Book { title reviews { rating } }', { title: 'The first', reviews: [{ rating: 5 }] }]
    ]) {
      const client = createSubscriptionClient(t, host)
      const received = take(client.iterate({ query }), 1)
      const publisher = setInterval(() => services[0].service.graphql.pubsub.publish({ topic: 'BOOK_ADDED', payload: { bookAdded: book } }), 20)
      try {
        assert.deepStrictEqual(await withTimeout(received, query), [{ data: { bookAdded: data } }])
      } finally {
        clearInterval(publisher)
      }
    }
  })

  test.describe('a field more than one subgraph publishes', () => {
    function counterSubgraph (name, enumValues) {
      const subscribed = deferred()
      return {
        name,
        subscribed,
        mercurius: {
          schema: `
            enum Source { ${enumValues.join(' ')} }
            type Query { ${name}: String }
            type Subscription { tick(source: Source!): String }
          `,
          subscription: true,
          resolvers: {
            Query: { [name]: () => name },
            Subscription: {
              tick: {
                subscribe: async (_, args, context) => {
                  const events = await context.pubsub.subscribe(`TICK.${name}`)
                  subscribed.resolve()
                  return events
                }
              }
            }
          }
        },
        listen: true
      }
    }

    test('should subscribe to the subgraph that onConflict chooses', async (t) => {
      for (const [onConflict, winner] of [['first', 'one'], ['last', 'two']]) {
        const subgraphs = { one: counterSubgraph('one', ['A']), two: counterSubgraph('two', ['A']) }
        const { services, host } = await composedServices(t, [subgraphs.one, subgraphs.two], { onConflict })
        const client = createSubscriptionClient(t, host)

        const received = take(client.iterate({ query: 'subscription { tick(source: A) }' }), 1)
        await withTimeout(subgraphs[winner].subscribed.promise, `subscribed to ${winner}`)
        const service = services.find(s => s.name === winner).service
        service.graphql.pubsub.publish({ topic: `TICK.${winner}`, payload: { tick: winner } })

        assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { tick: winner } }], onConflict)
      }
    })

    test('should subscribe to the subgraph that declares the value of the routing argument', async (t) => {
      const subgraphs = { one: counterSubgraph('one', ['ONE']), two: counterSubgraph('two', ['TWO']) }
      const { services, host } = await composedServices(t, [subgraphs.one, subgraphs.two], { onConflict: 'route' })
      const client = createSubscriptionClient(t, host)

      const received = take(client.iterate({ query: 'subscription { tick(source: TWO) }' }), 1)
      await withTimeout(subgraphs.two.subscribed.promise, 'subscribed to two')
      services.find(s => s.name === 'two').service.graphql.pubsub.publish({ topic: 'TICK.two', payload: { tick: 'two' } })

      assert.deepStrictEqual(await withTimeout(received, 'events'), [{ data: { tick: 'two' } }])
    })
  })

  test('should close the subscription to the subgraph when the composer service closes', async (t) => {
    const closed = deferred()
    const subscribed = deferred()
    const { service, host } = await composedServices(t, [{
      name: 'events',
      mercurius: {
        schema: eventsSchema,
        subscription: true,
        resolvers: {
          Subscription: {
            counter: {
              subscribe: async () => {
                subscribed.resolve()
                return {
                  [Symbol.asyncIterator] () { return this },
                  next: () => new Promise(() => {}),
                  return: async () => {
                    closed.resolve()
                    return { done: true, value: undefined }
                  }
                }
              }
            }
          }
        }
      },
      listen: true
    }])
    const client = createSubscriptionClient(t, host)

    client.iterate({ query: 'subscription { counter }' }).next().catch(() => {})
    await withTimeout(subscribed.promise, 'subscribed')

    await service.close()
    await withTimeout(closed.promise, 'closed')
  })
})
