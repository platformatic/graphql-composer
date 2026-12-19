function createDefaultHeadersAdapter () {
  const exclude = ['content-type', 'content-length']
  const predicate = ([name]) => !exclude.includes(name)

  return function headersAdapter (headers) {
    return Object.fromEntries(Object.entries(headers).filter(predicate))
  }
}

/**
 * the headers of a request as it was received, of the `rawHeaders` of the incoming message: the
 * names in lower case, and the values of a header that was sent more than once joined as Node
 * does for `headers`. Unlike `request.headers`, which a server may add to after the request was
 * received (Mercurius adds the payload a client sends with `connection_init` to it), these are
 * only what the client sent in the request itself.
 * @param {string[]} rawHeaders the names and the values, one after the other
 * @returns {Object}
 */
function headersOfRawHeaders (rawHeaders) {
  const headers = {}
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase()
    const separator = name === 'cookie' ? '; ' : ', '
    headers[name] = name in headers ? `${headers[name]}${separator}${rawHeaders[i + 1]}` : rawHeaders[i + 1]
  }
  return headers
}

module.exports = {
  createDefaultHeadersAdapter,
  headersOfRawHeaders
}
