'use strict'

const assert = require('node:assert')
const { test } = require('node:test')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

const book = { id: '1', title: 'The first' }

const argsAdapter = (partialResults) => ({ ids: partialResults.map(r => r.id) })

async function setup (t) {
  const services = await createGraphqlServices(t, [
    {
      name: 'books',
      mercurius: {
        schema: `
          type Book { id: ID! title: String }
          type Query { book: Book getBooksByIds(ids: [ID]!): [Book]! }
        `,
        resolvers: { Query: { book: () => book, getBooksByIds: (_, { ids }) => ids.map(() => book) } }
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
          Query: { getReviewBookByIds: (_, { ids }) => ids.map(id => ({ id, reviews: [{ id: 'r1', rating: 5 }] })) }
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
    options: { subgraphs: services.map(s => ({ name: s.name, server: { host: s.host }, entities: entities[s.name] })) }
  })
  return service
}

const expected = { book: { id: '1', title: 'The first', reviews: [{ rating: 5 }] } }

test('should resolve a root field that is selected more than once', async (t) => {
  const service = await setup(t)

  assert.deepStrictEqual(await graphqlRequest(service, '{ book { id title } book { reviews { rating } } }'), expected)
  assert.deepStrictEqual(await graphqlRequest(service, '{ book { reviews { rating } } book { id title } }'), expected)
})

test('should resolve a field of another subgraph that a named fragment selects', async (t) => {
  const service = await setup(t)

  assert.deepStrictEqual(
    await graphqlRequest(service, '{ book { ...F } } fragment F on Book { id title reviews { rating } }'),
    expected
  )
  assert.deepStrictEqual(
    await graphqlRequest(service, '{ book { id ...F } } fragment F on Book { title reviews { rating } }'),
    expected
  )
})
