/* eslint-disable no-restricted-globals */
import { createContext } from '.'
import { defineInvokeHandler } from '../../../invoke'
import { defineInvokeEventa } from '../../../invoke-shared'

// Existing non-Eventa protocol registered before Eventa attaches.
self.addEventListener('message', (event: MessageEvent) => {
  if (event.data && typeof event.data === 'object' && event.data.protocol === 'other') {
    self.postMessage({ protocol: 'other', echo: event.data.value })
  }
})

const { context: ctx } = createContext()

const invokeEvents = defineInvokeEventa<{ output: string }, { input: string }>('test-worker-coexist-invoke')
defineInvokeHandler(ctx, invokeEvents, ({ input }) => ({ output: `Eventa received: ${input}` }))
