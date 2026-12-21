// context.js
// ID request yang ikut ke mana pun request itu pergi, tanpa dioper lewat parameter.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

const storage = new AsyncLocalStorage()
const VALID_ID = /^[A-Za-z0-9._-]{8,64}$/

export const getContext = () => storage.getStore() ?? {}

export function propagationHeaders() {
  const requestId = storage.getStore()?.requestId
  return requestId ? { 'X-Request-Id': requestId } : {}
}

export function requestContext(req, res, next) {
  const incoming = req.get('x-request-id')
  req.id = VALID_ID.test(incoming ?? '') ? incoming : randomUUID()
  res.set('X-Request-Id', req.id)
  storage.run({ requestId: req.id }, next)
}