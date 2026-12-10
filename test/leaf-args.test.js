'use strict'

const assert = require('node:assert')
const { test } = require('node:test')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

const held = ['find', 'upload']

const schema = `
  enum Unit { KB MB }

  type Room { id: ID! can(actions: [String!]!): [String!]! size(unit: Unit = KB): Int! }

  type Query { room(id: ID!): Room }
`

const resolvers = {
  Query: {
    room: (_, { id }) => ({ id })
  },
  Room: {
    can: (_, { actions }) => actions.filter(action => held.includes(action)),
    size: (_, { unit }) => unit === 'MB' ? 1 : 1024
  }
}

async function setup (t) {
  const services = await createGraphqlServices(t, [{
    name: 'rooms-subgraph',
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
  return service
}

test('should pass a list argument of a leaf field to the subgraph', async (t) => {
  const service = await setup(t)

  const result = await graphqlRequest(service, '{ room(id: "1") { id can(actions: ["upload", "delete"]) } }')

  assert.deepStrictEqual(result, { room: { id: '1', can: ['upload'] } })
})

test('should pass a list argument of a leaf field given by a variable to the subgraph', async (t) => {
  const service = await setup(t)

  const result = await graphqlRequest(
    service,
    'query ($actions: [String!]!) { room(id: "1") { can(actions: $actions) } }',
    { actions: ['find', 'delete'] }
  )

  assert.deepStrictEqual(result, { room: { can: ['find'] } })
})

test('should pass an enum argument of a leaf field to the subgraph', async (t) => {
  const service = await setup(t)

  const literal = await graphqlRequest(service, '{ room(id: "1") { size(unit: MB) } }')
  const variable = await graphqlRequest(service, 'query ($unit: Unit) { room(id: "1") { size(unit: $unit) } }', { unit: 'MB' })

  assert.deepStrictEqual(literal, { room: { size: 1 } })
  assert.deepStrictEqual(variable, { room: { size: 1 } })
})

test('should let the subgraph default an argument of a leaf field the client leaves out', async (t) => {
  const service = await setup(t)

  const result = await graphqlRequest(service, '{ room(id: "1") { size } }')

  assert.deepStrictEqual(result, { room: { size: 1024 } })
})
