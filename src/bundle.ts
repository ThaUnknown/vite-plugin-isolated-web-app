import { KeyObject } from 'node:crypto'

import webbundle from 'rollup-plugin-webbundle'
import { WebBundleId, type ISigningStrategy } from 'wbn-sign'

import type { Plugin } from 'vite'

export interface BundleOptions {
  /** Ed25519 or ECDSA P-256 private key, or a `wbn-sign` strategy. The key sets the app ID. */
  signingKey: KeyObject | ISigningStrategy
  fileName?: string
}

// Explicit headers stop `rollup-plugin-webbundle` from logging its defaults.
const BUNDLE_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy':
    "base-uri 'none'; default-src 'self'; object-src 'none'; frame-src 'self' https: blob: data:; " +
    "connect-src 'self' https: wss: blob: data:; script-src 'self' 'wasm-unsafe-eval'; " +
    "img-src 'self' https: blob: data:; media-src 'self' https: blob: data:; font-src 'self' blob: data:; " +
    "style-src 'self' 'unsafe-inline'; require-trusted-types-for 'script'; frame-ancestors 'self';"
}

export function signedWebBundle (options: BundleOptions): Plugin {
  const { signingKey, fileName = 'app.swbn' } = options
  return {
    name: 'isolated-web-app:signed-web-bundle',
    apply: 'build',
    enforce: 'post',
    async generateBundle (outputOptions, bundle) {
      const publicKey = signingKey instanceof KeyObject ? signingKey : await signingKey.getPublicKey()
      const baseURL = new WebBundleId(publicKey).serializeWithIsolatedWebAppOrigin()
      const plugin = webbundle({
        baseURL,
        output: fileName,
        headerOverride: BUNDLE_HEADERS,
        integrityBlockSign: signingKey instanceof KeyObject ? { key: signingKey } : { strategy: signingKey }
      })
      await plugin.generateBundle.call(this, outputOptions, bundle)
      this.info(`Signed web bundle ${fileName} for ${baseURL}`)
    }
  }
}
