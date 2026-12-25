import { expect, test } from 'vitest'

declare const trustedTypes: { createPolicy: (name: string, rules: { createScriptURL: (url: string) => string }) => { createScriptURL: (url: string) => string } }

const policy = trustedTypes.createPolicy('workers-test', { createScriptURL: (url) => url })

function startWorker (url: string, type: WorkerType = 'module'): Promise<unknown> {
  const worker = new Worker(policy.createScriptURL(url), { type })
  return new Promise((resolve) => {
    worker.onmessage = ({ data }) => resolve(data)
    worker.onerror = () => resolve('error')
    setTimeout(resolve, 5000, 'lost')
  }).finally(() => worker.terminate())
}

test('all module workers start, also many at the same time', async () => {
  const url = new URL('./worker.ts?worker_file&type=module', import.meta.url)
  const results = await Promise.all(Array.from({ length: 100 }, (_, index) => startWorker(`${url}&start=${index}`)))
  expect(results).toEqual(results.map(() => 42))
})

test('a worker can start a worker', async () => {
  expect(await startWorker(new URL('./outer-worker.ts?worker_file&type=module', import.meta.url).href)).toBe(42)
})

test('a worker without a script gets an error event', async () => {
  expect(await startWorker('/missing-worker.js?worker_file&type=module')).toBe('error')
})

test('a worker that closes while it loads does not block the next load', async () => {
  const workers: Worker[] = []
  const times: number[] = []
  for (let index = 0; index < 20; index++) {
    // Chrome frees the connections at once if the page stops the worker, so let the worker close itself.
    workers.push(new Worker(policy.createScriptURL(new URL(`./closing-worker.ts?worker_file&type=module&start=${index}`, import.meta.url).href), { type: 'module' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    const start = performance.now()
    await (await fetch(`/test/worker-module.ts?next=${index}`)).text()
    times.push(performance.now() - start)
  }
  expect(Math.max(...times)).toBeLessThan(1000)
}, 60_000)

test('importScripts() and a synchronous XMLHttpRequest do not wait', async () => {
  const start = performance.now()
  const results = await Promise.all(Array.from({ length: 40 }, (_, index) => startWorker(`/blocking-worker.js?start=${index}`, 'classic')))
  expect(results).toEqual(results.map(() => 'imported and requested'))
  expect(performance.now() - start).toBeLessThan(3000)
})

test('a worker can read its own script synchronously', async () => {
  const start = performance.now()
  expect(await startWorker(new URL('./self-reading-worker.ts?worker_file&type=module', import.meta.url).href)).toBe('read')
  expect(performance.now() - start).toBeLessThan(3000)
})
