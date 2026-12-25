import './worker-module.ts'

declare const trustedTypes: { createPolicy: (name: string, rules: { createScriptURL: (url: string) => string }) => { createScriptURL: (url: string) => string } }

const policy = trustedTypes.createPolicy('outer-worker', { createScriptURL: (url) => url })
const worker = new Worker(policy.createScriptURL(new URL('./worker.ts?worker_file&type=module', import.meta.url).href), { type: 'module' })
worker.onmessage = ({ data }) => postMessage(data)
