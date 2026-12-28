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
  enum Color { RED GREEN }

  type Query {
    color: Color
    requiredColor: Color!
    colors: [Color!]!
    requiredBoolean: Boolean!
    ids: [ID!]!
    matrix: [[Int!]]
  }

  type Mutation { paint(color: Color!): Color! }
`

const resolvers = {
  Query: {
    color: () => 'RED',
    requiredColor: () => 'GREEN',
    colors: () => ['RED', 'GREEN'],
    requiredBoolean: () => false,
    ids: () => ['1', '2'],
    matrix: () => [[1], null]
  },
  Mutation: {
    paint: (_, { color }) => color
  }
}

const cases = [
  ['an enum', '{ color }', { color: 'RED' }],
  ['a non-null enum', '{ requiredColor }', { requiredColor: 'GREEN' }],
  ['a list of enums', '{ colors }', { colors: ['RED', 'GREEN'] }],
  ['a non-null scalar', '{ requiredBoolean }', { requiredBoolean: false }],
  ['a list of scalars', '{ ids }', { ids: ['1', '2'] }],
  ['a list of lists', '{ matrix }', { matrix: [[1], null] }],
  ['a non-null enum, as a mutation', 'mutation { paint(color: GREEN) }', { paint: 'GREEN' }]
]

for (const [name, query, expected] of cases) {
  test(`should resolve a root field returning ${name}`, async (t) => {
    const services = await createGraphqlServices(t, [{
      name: 'colors-subgraph',
      mercurius: { schema, resolvers },
      listen: true
    }])
    const options = {
      subgraphs: services.map(service => ({
        name: service.name,
        server: { host: service.host }
      }))
    }
    const { service } = await createComposerService(t, { compose, options })

    assert.deepStrictEqual(await graphqlRequest(service, query), expected)
  })
}
