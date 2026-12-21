'use strict'

const assert = require('node:assert')
const { test } = require('node:test')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

const schema = `
  enum Status { UP DOWN }

  type Query {
    name: String
    nameNonNull: String!
    counts: [Int]
    countsNonNull: [Int!]!
    status: Status
    statusNonNull: Status!
    statuses: [Status!]
  }
`

const resolvers = {
  Query: {
    name: () => 'one',
    nameNonNull: () => 'two',
    counts: () => [1, 2],
    countsNonNull: () => [3, 4],
    status: () => 'UP',
    statusNonNull: () => 'DOWN',
    statuses: () => ['UP', 'DOWN']
  }
}

test('should resolve a root field of any scalar or enum type, wrapped or not', async (t) => {
  const services = await createGraphqlServices(t, [{
    name: 'kinds-subgraph',
    mercurius: { schema, resolvers },
    listen: true
  }])
  const { service } = await createComposerService(t, {
    compose,
    options: { subgraphs: services.map(s => ({ name: s.name, server: { host: s.host } })) }
  })

  assert.deepStrictEqual(await graphqlRequest(service, '{ name nameNonNull counts countsNonNull status statusNonNull statuses }'), {
    name: 'one',
    nameNonNull: 'two',
    counts: [1, 2],
    countsNonNull: [3, 4],
    status: 'UP',
    statusNonNull: 'DOWN',
    statuses: ['UP', 'DOWN']
  })
})
