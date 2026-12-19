'use strict'

const { createClient } = require('graphql-ws')
const { WebSocket, Headers } = require('undici')

// The headers of the request a subscription comes in by that the connection to the subgraph sets
// itself, or that are hop-by-hop: sending them to the subgraph would break its handshake, or its
// request.
const CONNECTION_HEADERS = new Set([
  'connection',
  'content-length',
  'content-type',
  'host',
  'http2-settings',
  'keep-alive',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade'
])

/**
 * the headers a request is sent to a subgraph with, for a subscription: the ones a query is sent
 * with (see `createDefaultHeadersAdapter`), without those of the connection of the client, the
 * WebSocket handshake of its subscription
 * @param {Object} headers the headers of the request, adapted
 * @returns {Object}
 */
function withoutConnectionHeaders (headers) {
  const kept = {}
  for (const [name, value] of Object.entries(headers)) {
    const lowerCaseName = name.toLowerCase()
    if (CONNECTION_HEADERS.has(lowerCaseName) || lowerCaseName.startsWith('sec-websocket-')) { continue }
    kept[name] = value
  }
  return kept
}

/**
 * the WebSocket URL of a subgraph, the one of its server with the scheme of the WebSocket,
 * unless the subgraph sets its own with `server.subscriptionUrl`, a string or a function, which is
 * called for each subscription
 * @param {Object} server the validated server options of the subgraph
 * @returns {Promise<string>}
 */
async function subscriptionUrl (server) {
  if (typeof server.subscriptionUrl === 'function') {
    return server.subscriptionUrl()
  }

  if (typeof server.subscriptionUrl === 'string') {
    return server.subscriptionUrl
  }

  const url = new URL(`${server.host}${server.graphqlEndpoint}`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/**
 * check what the WebSocket of a subscription is constructed with: graphql-ws constructs it where
 * nothing awaits it, so a throw there is an unhandled rejection that ends the process, and the
 * subscription of the client never answers. Here a throw rejects the `subscribe` resolver, and
 * the client gets the error.
 * @param {string} subgraphName
 * @param {string} url the WebSocket URL of the subgraph
 * @param {Object} headers the headers the connection is opened with
 */
function validateConnection (subgraphName, url, headers) {
  let parsed
  try {
    parsed = new URL(url)
  } catch (err) {
    throw new Error(`The subscription URL of subgraph '${subgraphName}' is not a URL: ${url}`, { cause: err })
  }

  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`The subscription URL of subgraph '${subgraphName}' is not a ws: or wss: URL: ${url}`)
  }

  try {
    new Headers(headers) // eslint-disable-line no-new
  } catch (err) {
    throw new Error(`The headers of the subscription to subgraph '${subgraphName}' are not legal HTTP headers`, { cause: err })
  }
}

function toError (subgraphName, error) {
  if (Array.isArray(error)) {
    // the errors of a message of the protocol, the validation of the subscription for example
    return new Error(error[0]?.message ?? 'Unknown subgraph subscription error', { cause: error })
  }

  if (error?.type === 'error') {
    // the error event of a socket that could not be opened: the subgraph is not reachable, or refuses
    // the handshake
    return new Error(`The subscription to subgraph '${subgraphName}' could not be opened`, { cause: error.error ?? error })
  }

  if (typeof error?.code === 'number') {
    // the close event of a socket the subgraph closed, or that could not be opened
    const reason = error.reason ? ` ${error.reason}` : ''
    return new Error(`The subscription to subgraph '${subgraphName}' was closed (code ${error.code})${reason}`, { cause: error })
  }

  return error instanceof Error ? error : new Error(String(error), { cause: error })
}

/**
 * subscribe to a subgraph, over WebSocket with the graphql-transport-ws protocol of graphql-ws;
 * the subscription is its own connection, so that it is opened with the headers of the request
 * it is for, and it is closed with the iterator
 *
 * The iterator yields each event the subgraph publishes as its `data` and its `errors`, when it
 * has some, for the event to fail alone. It returns when the
 * subgraph completes the subscription, and throws when the subgraph answers with an error message, closes the
 * connection or is not reachable, after the events it published before; a `return()` unsubscribes
 * and closes the connection at once, also while the next event is awaited.
 * @param {Object} options
 * @param {string} options.subgraphName
 * @param {string} options.url the WebSocket URL of the subgraph
 * @param {Object} options.headers the headers the connection is opened with
 * @param {string} options.query the subscription, as sent to the subgraph
 * @param {number} options.queueSize how many events may wait for the subscriber, before the
 * subscription ends with an error
 * @param {number} options.ackTimeout how long, in milliseconds, the subgraph has to acknowledge the
 * connection, before the subscription ends with an error
 * @param {number} options.keepAlive the interval, in milliseconds, the connection is pinged at, 0
 * for never
 * @param {Function} options.onStop called once, when the subscription to the subgraph is over and
 * its connection closed
 * @returns {AsyncIterableIterator<Object>}
 * @throws {Error} when the URL is not a WebSocket URL, or a header is not a legal one
 */
function subscribeToSubgraph ({ subgraphName, url, headers, query, queueSize, ackTimeout, keepAlive, onStop }) {
  const handshakeHeaders = withoutConnectionHeaders(headers)
  validateConnection(subgraphName, url, handshakeHeaders)
  const client = createClient({
    url,
    lazy: true,
    // a subscription that fails ends, its subscriber chooses whether to subscribe again
    retryAttempts: 0,
    // graphql-ws waits for the acknowledgement for as long as it takes unless it is told, and a
    // subgraph that accepts the connection and does not answer would leave the subscription pending
    connectionAckWaitTimeout: ackTimeout,
    keepAlive,
    webSocketImpl: class SubgraphWebSocket extends WebSocket {
      constructor (url, protocols) {
        super(url, { protocols, headers: handshakeHeaders })
      }
    }
  })

  // what the subgraph published, and how it ended, until the iterator takes it; or the takers
  // of the iterator that wait for it
  const entries = []
  const takers = []
  // the subgraph ended the subscription: nothing is published after it
  let ended = false
  let closed = false
  let stopped = false
  let acknowledged = false

  client.on('connected', () => { acknowledged = true })

  // graphql-ws connects again after a close with code 1000 while a subscription is active, as it
  // sees a close that is not an error, whatever `retryAttempts` is, and subscribes again at once
  // without a wait: the subscription would end up in a loop, and its subscriber told nothing
  client.on('closed', (event) => {
    if (event.code === 1000) {
      publish({ error: toError(subgraphName, event) })
    }
  })

  const unsubscribe = client.subscribe({ query }, {
    next ({ data, errors }) {
      // only the `error` message ends a subscription in the protocol: a result with errors is an
      // event like the others, for its subscriber to resolve with its errors
      publish({ value: { data, errors } })
    },
    error (err) {
      publish({ error: toError(subgraphName, err) })
    },
    complete () {
      publish({ done: true })
    }
  })

  function publish (entry) {
    if (closed || ended) { return }
    // the subscriber takes an event once it is done with the one before, and the subgraph
    // publishes as fast as it likes: what waits is bounded, the subscription ends when it is full
    if (!entry.error && !entry.done && entries.length >= queueSize) {
      entry = { error: new Error(`The subscriber of the subscription to subgraph '${subgraphName}' is too slow: more than ${queueSize} events are waiting for it`) }
    }
    if (entry.error || entry.done) {
      ended = true
      stop()
    }
    entries.push(entry)
    serve()
  }

  function serve () {
    while (entries.length > 0 && takers.length > 0) {
      const entry = entries.shift()
      const taker = takers.shift()

      if (entry.error) {
        close()
        taker.reject(entry.error)
      } else if (entry.done) {
        close()
        taker.resolve({ done: true, value: undefined })
      } else {
        taker.resolve({ done: false, value: entry.value })
      }
    }
  }

  // the subscription to the subgraph ends, and its connection with it
  function stop () {
    if (stopped) { return }
    stopped = true
    onStop?.()
    unsubscribe()
    client.dispose().catch(noop)
    // dispose waits for the connection to be acknowledged before it closes it, and a subgraph that
    // does not acknowledge would keep its socket open for good
    if (!acknowledged) { client.terminate() }
  }

  // the subscription to the subgraph ends with the iterator; the connection is closed without
  // waiting for it to be acknowledged, the subscriber is not to wait for a subgraph that does not answer
  function close () {
    if (closed) { return }
    closed = true
    entries.length = 0
    stop()
    for (const taker of takers.splice(0)) {
      taker.resolve({ done: true, value: undefined })
    }
  }

  return {
    next () {
      if (closed) { return Promise.resolve({ done: true, value: undefined }) }
      return new Promise((resolve, reject) => {
        takers.push({ resolve, reject })
        serve()
      })
    },

    return () {
      close()
      return Promise.resolve({ done: true, value: undefined })
    },

    throw (err) {
      close()
      return Promise.reject(err)
    },

    [Symbol.asyncIterator] () {
      return this
    }
  }
}

/**
 * the events of an iterator of the events of a subscription, each with `properties` added
 * @param {AsyncIterableIterator<Object>} events
 * @param {Object} properties
 * @returns {AsyncIterableIterator<Object>}
 */
function withProperties (events, properties) {
  return {
    async next () {
      const result = await events.next()
      return result.done ? result : { done: false, value: { ...result.value, ...properties } }
    },

    return: () => events.return(),
    throw: (err) => events.throw(err),

    [Symbol.asyncIterator] () {
      return this
    }
  }
}

function noop () {}

module.exports = { subscribeToSubgraph, subscriptionUrl, withProperties, withoutConnectionHeaders }
