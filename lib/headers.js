function createDefaultHeadersAdapter () {
  // The host is the one of the composer: a subgraph gets the one of its own url, so that a
  // subgraph behind a proxy that routes by host is reached.
  const exclude = ['content-type', 'content-length', 'host']
  const predicate = ([name]) => !exclude.includes(name)

  return function headersAdapter (headers) {
    return Object.fromEntries(Object.entries(headers).filter(predicate))
  }
}

module.exports = {
  createDefaultHeadersAdapter
}
