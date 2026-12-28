'use strict'

const assert = require('node:assert')
const { test } = require('node:test')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

test('should fetch the entities of a mutation result with queries', async (t) => {
  const operations = []
  const services = await createGraphqlServices(t, [
    {
      name: 'books-subgraph',
      mercurius: {
        schema: 'type Book { id: ID! } type Query { books(ids: [ID]!): [Book] } type Mutation { addBook(id: ID!): Book }',
        resolvers: {
          Query: { books: (_, { ids }) => ids.map(id => ({ id })) },
          Mutation: { addBook: (_, { id }) => ({ id }) }
        }
      },
      listen: true
    },
    {
      name: 'reviews-subgraph',
      mercurius: {
        // a Mutation type of its own, which a follow-up sent as a mutation would be validated against
        schema: 'type Book { id: ID! reviews: [String] } type Query { reviewsBooks(ids: [ID]!): [Book] } type Mutation { noop: Boolean }',
        resolvers: {
          Query: {
            reviewsBooks: (_, { ids }, context, info) => {
              operations.push(info.operation.operation)
              return ids.map(id => ({ id }))
            }
          },
          Mutation: { noop: () => true },
          Book: { reviews: book => [`review of ${book.id}`] }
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
  const { service } = await createComposerService(t, { compose, options })

  const result = await graphqlRequest(service, 'mutation { addBook(id: "1") { id reviews } }')

  assert.deepStrictEqual(result, { addBook: { id: '1', reviews: ['review of 1'] } })
  assert.deepStrictEqual(operations, ['query'])
})
