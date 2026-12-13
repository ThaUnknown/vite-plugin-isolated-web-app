import { generateKeyPairSync } from 'node:crypto'

import { defineConfig } from 'vitest/config'

import { isolatedWebApp } from './src/index.ts'
import { isolatedWebAppProvider } from './src/vitest.ts'

export default defineConfig({
  plugins: [
    isolatedWebApp({
      manifest: {
        name: 'IWA plugin demo',
        permissions_policy: { 'direct-sockets': ['self'], 'controlled-frame': ['self'] }
      },
      // Demo only. A real app must sign every version with the same key.
      bundle: { signingKey: generateKeyPairSync('ed25519').privateKey },
      chrome: { browser: 'chrome' }
    })
  ],
  // `dist/` is the build output of the plugin itself.
  build: { outDir: 'dist-demo' },
  test: {
    browser: {
      enabled: true,
      provider: isolatedWebAppProvider(),
      headless: true,
      instances: [{ browser: 'chrome' }]
    }
  }
})
