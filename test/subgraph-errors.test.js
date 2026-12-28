'use strict'

const assert = require('node:assert')
const { test } = require('node:test')
const { ErrorWithProps } = require('mercurius')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

const extensions = { code: 'REVISION_CONFLICT', statusCode: 409, custom: { revision: 2 } }

function conflict () {
  throw new ErrorWithProps('Revision conflict', extensions)
}

async function setup (t, mercurius) {
  const services = await createGraphqlServices(t, [
    {
      name: 'books-subgraph',
      mercurius: {
        schema: 'type Book { id: ID! } type Query { book(id: ID!): Book books(ids: [ID]!): [Book] } type Mutation { update(id: ID!): Book }',
        resolvers: {
          Query: {
            book: (_, { id }) => ({ id }),
            books: (_, { ids }) => ids.map(id => ({ id }))
          },
          Mutation: { update: conflict }
        }
      },
      listen: true
    },
    {
      name: 'reviews-subgraph',
      mercurius: {
        schema: 'type Book { id: ID! reviews: [String] } type Query { reviewsBooks(ids: [ID]!): [Book] }',
        resolvers: {
          Query: { reviewsBooks: conflict }
        }
      },
      listen: true
    }
  ])

  const options = {
    subgraphs: services.map((service, i) => ({
      name: service.name,
      server: { host: service.host },
      entities: {
        Book: {
          pkey: 'id',
          resolver: { name: i === 0 ? 'books' : 'reviewsBooks', argsAdapter: books => ({ ids: books.map(b => b.id) }) }
        }
      }
    }))
  }

  const { service } = await createComposerService(t, { compose, options, mercurius })
  return service
}

function assertConflict (path) {
  return errors => {
    assert.strictEqual(errors.length, 1)
    assert.strictEqual(errors[0].message, 'Revision conflict')
    assert.deepStrictEqual(errors[0].path, path)
    assert.deepStrictEqual(errors[0].extensions, extensions)
    return true
  }
}

for (const [engine, mercurius] of [['graphql', undefined], ['graphql-jit', { jit: 1 }]]) {
  test(`should answer with the extensions of a subgraph error (${engine})`, async (t) => {
    const service = await setup(t, mercurius)

    // jit compiles a query once it has run often enough
    for (let i = 0; i < 3; i++) {
      await assert.rejects(graphqlRequest(service, 'mutation { updated: update(id: "1") { id } }'), assertConflict(['updated']))
    }
  })
}

test('should answer with the extensions of an error of an entity resolved in another subgraph', async (t) => {
  const service = await setup(t)

  await assert.rejects(graphqlRequest(service, '{ book(id: "1") { id reviews } }'), assertConflict(['book']))
})
