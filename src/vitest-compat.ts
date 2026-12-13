import { hash } from 'node:crypto'

import type { ServerResponse } from 'node:http'

export const INLINE_SCRIPT_PREFIX = '/@iwa-inline-script/'
export const BOOTSTRAP_PATH = '/@iwa-bootstrap.js'

export const IMPORT_MAP_PROBE_HASH = hash(
  'sha256',
  JSON.stringify({ imports: { __vitest_import_map_probe__: '/__vitest_import_map_probe__' } }),
  'base64'
)

/**
 * Trusted Types block the `script.textContent` import maps of Vitest, so allow import map JSON only.
 * Vitest maps stack frames only for http(s) URLs, so rewrite the app origin to the dev server.
 */
export const createBootstrapScript = (devServerOrigin: string) => /* js */`
const appOrigin = location.origin + '/'
const devServerOrigin = ${JSON.stringify(`${devServerOrigin}/`)}
Error.prepareStackTrace = (error, callSites) => {
  let header
  try {
    header = String(error)
  } catch {
    header = 'Error'
  }
  return [header, ...callSites.map((callSite) => '    at ' + callSite)].join('\\n').replaceAll(appOrigin, devServerOrigin)
}

if (self.trustedTypes && !trustedTypes.defaultPolicy) {
  trustedTypes.createPolicy('default', {
    createScript(input) {
      try {
        const value = JSON.parse(input)
        return value && typeof value === 'object' && 'imports' in value ? input : null
      } catch {
        return null
      }
    },
  })
}
`

/** The IWA CSP blocks inline scripts. */
export function moveInlineScripts (html: string, scripts: Map<string, string>): string {
  const withBootstrap = html.replace(/<head\b[^>]*>/i, (tag) => `${tag}<script src="${BOOTSTRAP_PATH}"></script>`)
  return withBootstrap.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (tag, attributes: string, content: string) => {
    if (/\bsrc\s*=/i.test(attributes) || /type\s*=\s*["']?(importmap|application\/json)/i.test(attributes)) return tag
    if (content.trim() === '') return tag
    const id = hash('sha256', content, 'hex').slice(0, 16)
    scripts.set(id, content)
    return `<script${attributes} src="${INLINE_SCRIPT_PREFIX}${id}.js"></script>`
  })
}

export function rewriteHtmlResponse (response: ServerResponse, rewrite: (html: string) => string): void {
  const write = response.write.bind(response) as (...args: unknown[]) => boolean
  const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse
  const chunks: Buffer[] = []
  const isHtml = () => String(response.getHeader('Content-Type') ?? '').includes('text/html')
  const toBuffer = (chunk: unknown, encoding?: unknown) =>
    Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' && Buffer.isEncoding(encoding) ? encoding : 'utf8')

  response.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (!isHtml()) return write(chunk, ...rest)
    chunks.push(toBuffer(chunk, rest[0]))
    if (typeof rest.at(-1) === 'function') (rest.at(-1) as () => void)()
    return true
  }) as ServerResponse['write']

  response.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (!isHtml()) return end(chunk, ...rest)
    if (chunk !== undefined && typeof chunk !== 'function') chunks.push(toBuffer(chunk, rest[0]))
    const html = rewrite(Buffer.concat(chunks).toString('utf8'))
    response.removeHeader('Content-Length')
    return end(html, 'utf8')
  }) as ServerResponse['end']
}

export function replaceOrThrow (code: string, search: string, replacement: string, packageName: string): string {
  if (!code.includes(search)) {
    throw new Error(`isolated-web-app: this version of ${packageName} is not supported. Code to patch not found: ${search}`)
  }
  return code.replace(search, replacement)
}
