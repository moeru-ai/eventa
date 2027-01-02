import type { WSContext, WSMessageReceive } from 'hono/ws'

/**
 * Reads a Hono WebSocket payload as text.
 *
 * @example
 * await readMessageText('hello')
 * // => 'hello'
 */
export async function readMessageText(data: WSMessageReceive): Promise<string> {
  if (typeof data === 'string') {
    return data
  }
  if (data instanceof Blob) {
    return data.text()
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data)
  }
  throw new TypeError('Unsupported Hono websocket message payload')
}

/**
 * Returns the identity that stays stable for one connection.
 *
 * `@hono/bun` allocates a new `WSContext` for every event, so only the
 * underlying `ws.raw` socket can be compared across hooks. Sending through any
 * of those wrappers is safe because each one delegates to the same socket.
 */
export function getConnectionKey(ws: WSContext): unknown {
  return ws.raw ?? ws
}
