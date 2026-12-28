'use strict'

const assert = require('node:assert')
const { test } = require('node:test')
const { GraphQLScalarType, valueFromASTUntyped } = require('graphql')

const {
  createComposerService,
  createGraphqlServices,
  graphqlRequest
} = require('./helper')
const { compose } = require('../lib')

const JSONScalar = new GraphQLScalarType({
  name: 'JSON',
  serialize: value => value,
  parseValue: value => value,
  parseLiteral: valueFromASTUntyped
})

const schema = `
  scalar JSON

  enum Color { RED GREEN }

  input Filter { meta: JSON, tag: String, color: Color }

  type Room { id: ID! echo(value: JSON, filter: Filter, list: [JSON]): JSON }

  type Query {
    echo(value: JSON, filter: Filter, list: [JSON]): JSON
    color(color: Color!): String
    sent(value: JSON, other: JSON): JSON
    room(id: ID!): Room
  }

  type Mutation { update(id: ID!, parent: ID): JSON }
`

// what the resolver gets: the arguments it is called with, the ones left out are absent
const echo = args => ({ ...args })

const resolvers = {
  Query: {
    echo: (_, args) => echo(args),
    color: (_, { color }) => color,
    sent: (_, args, context) => context.reply.request.body.variables ?? null,
    room: (_, { id }) => ({ id })
  },
  Room: {
    echo: (_, args) => echo(args)
  },
  Mutation: {
    update: (_, args) => echo(args)
  }
}

async function setup (t, mercurius) {
  const services = await createGraphqlServices(t, [{
    name: 'rooms-subgraph',
    mercurius: { schema, resolvers },
    listen: true
  }])
  // the SDL of the subgraph declares the scalar, its functions are set here
  const subgraph = services[0].service
  Object.assign(subgraph.graphql.schema.getType('JSON'), {
    serialize: JSONScalar.serialize,
    parseValue: JSONScalar.parseValue,
    parseLiteral: JSONScalar.parseLiteral
  })

  const options = {
    subgraphs: services.map(service => ({
      name: service.name,
      server: { host: service.host }
    }))
  }

  const { service } = await createComposerService(t, { compose, options, mercurius })
  return service
}

// keys which are not GraphQL names: no literal can hold them
const json = { 'a-b': 1, $schema: 'x', 1: [{ 'c d': null }] }

for (const [engine, mercurius] of [['graphql', undefined], ['graphql-jit', { jit: 1 }]]) {
  // jit compiles a query once it has run often enough
  async function request (service, query, variables) {
    let result
    for (let i = 0; i < 3; i++) {
      result = await graphqlRequest(service, query, variables)
    }
    return result
  }

  test(`should pass a JSON variable with any keys to the subgraph (${engine})`, async (t) => {
    const service = await setup(t, mercurius)

    const query = `query ($json: JSON) {
      echo(value: $json, filter: { meta: $json, tag: "a" }, list: [$json, 2])
      room(id: "1") { echo(value: $json) }
    }`
    const result = await request(service, query, { json })

    assert.deepStrictEqual(result, {
      echo: { value: json, filter: { meta: json, tag: 'a' }, list: [json, 2] },
      room: { echo: { value: json } }
    })
  })

  test(`should pass null literals to the subgraph (${engine})`, async (t) => {
    const service = await setup(t, mercurius)

    const query = `{
      echo(value: null, filter: { tag: null }, list: [null, 1])
      room(id: "1") { echo(value: null) }
    }`
    const result = await request(service, query)

    assert.deepStrictEqual(result, {
      echo: { value: null, filter: { tag: null }, list: [null, 1] },
      room: { echo: { value: null } }
    })
  })

  test(`should pass null variables to the subgraph (${engine})`, async (t) => {
    const service = await setup(t, mercurius)

    const query = `mutation ($id: ID!, $parent: ID) {
      update(id: $id, parent: $parent)
    }`
    const result = await request(service, query, { id: '1', parent: null })

    assert.deepStrictEqual(result, { update: { id: '1', parent: null } })
  })

  test(`should leave out a variable the client does not send (${engine})`, async (t) => {
    const service = await setup(t, mercurius)

    const query = 'query ($json: JSON, $tag: String) { echo(value: $json, filter: { tag: $tag }) }'
    const result = await request(service, query)

    assert.deepStrictEqual(result, { echo: { filter: {} } })
  })
}

test('should declare a variable with its default', async (t) => {
  const service = await setup(t)

  // the nullable variable is only valid for the non-null argument because of its default
  const query = 'query ($color: Color = GREEN) { color(color: $color) }'

  assert.deepStrictEqual(await graphqlRequest(service, query), { color: 'GREEN' })
  assert.deepStrictEqual(await graphqlRequest(service, query, { color: 'RED' }), { color: 'RED' })
})

test('should send to the subgraph only the variables its query uses', async (t) => {
  const service = await setup(t)

  const query = `query ($used: JSON, $unused: JSON) {
    sent(value: $used)
    echo(value: $unused)
  }`
  const result = await graphqlRequest(service, query, { used: 1, unused: 2 })

  assert.deepStrictEqual(result, { sent: { used: 1 }, echo: { value: 2 } })
})

test('should pass variables to the subgraph of a field resolved as an entity', async (t) => {
  const services = await createGraphqlServices(t, [
    {
      name: 'books-subgraph',
      mercurius: {
        schema: 'type Book { id: ID! } type Query { book(id: ID!): Book books(ids: [ID]!): [Book] }',
        resolvers: {
          Query: {
            book: (_, { id }) => ({ id }),
            books: (_, { ids }) => ids.map(id => ({ id }))
          }
        }
      },
      listen: true
    },
    {
      name: 'reviews-subgraph',
      mercurius: {
        schema: 'type Book { id: ID! reviews(tag: String): [String] } type Query { reviewsBooks(ids: [ID]!): [Book] }',
        resolvers: {
          Query: { reviewsBooks: (_, { ids }) => ids.map(id => ({ id })) },
          Book: { reviews: (book, { tag }) => [`${book.id} ${tag}`] }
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

  const query = 'query ($id: ID!, $tag: String) { book(id: $id) { id reviews(tag: $tag) } }'
  const result = await graphqlRequest(service, query, { id: '1', tag: 'new' })

  assert.deepStrictEqual(result, { book: { id: '1', reviews: ['1 new'] } })
})
