'use strict'

const assert = require('node:assert')
const { test } = require('node:test')

const { compose } = require('../')
const { createComposerService, createGraphqlServices, graphqlRequest } = require('./helper')

const subgraphs = [
  {
    name: 'books',
    mercurius: {
      schema: 'type Query {\n  book: String\n}',
      resolvers: {
        Query: {
          book: (_, args, context) => {
            context.reply.header('cache-control', 'public, max-age=60')
            return 'Dune'
          }
        }
      }
    },
    listen: true
  },
  {
    name: 'authors',
    mercurius: {
      schema: 'type Query {\n  author: String\n}',
      resolvers: { Query: { author: () => 'Frank Herbert' } }
    },
    listen: true
  }
]

test('onSubgraphResponse gets the response of each subgraph query of a request', async t => {
  const services = await createGraphqlServices(t, subgraphs)
  const responses = []
  const { service } = await createComposerService(t, {
    compose,
    options: {
      subgraphs: services.map(s => ({ name: s.name, server: { host: s.host } })),
      onSubgraphResponse: (context, subgraph, response) => {
        responses.push({ requestId: context.reply.request.id, subgraph, ...response })
      }
    }
  })
  let requestId
  service.addHook('onRequest', async request => { requestId = request.id })

  const data = await graphqlRequest(service, '{ book author }')

  assert.deepStrictEqual(data, { book: 'Dune', author: 'Frank Herbert' })
  assert.deepStrictEqual(
    responses.map(r => [r.requestId, r.subgraph, r.statusCode, r.headers['cache-control']]),
    [
      [requestId, 'books', 200, 'public, max-age=60'],
      [requestId, 'authors', 200, undefined]
    ]
  )
})

test('a request runs with no onSubgraphResponse', async t => {
  const services = await createGraphqlServices(t, subgraphs)
  const { service } = await createComposerService(t, {
    compose,
    options: { subgraphs: services.map(s => ({ name: s.name, server: { host: s.host } })) }
  })

  assert.deepStrictEqual(await graphqlRequest(service, '{ book }'), { book: 'Dune' })
})
