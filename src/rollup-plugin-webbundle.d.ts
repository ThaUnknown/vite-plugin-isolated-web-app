declare module 'rollup-plugin-webbundle' {
  import type { KeyObject } from 'node:crypto'
  import type { ISigningStrategy } from 'wbn-sign'

  interface WebBundleOptions {
    baseURL: string
    output?: string
    headerOverride?: Record<string, string>
    integrityBlockSign: { key: KeyObject } | { strategy: ISigningStrategy }
  }

  export default function webbundle(options: WebBundleOptions): {
    name: string
    generateBundle: (this: unknown, outputOptions: unknown, bundle: unknown) => Promise<void>
  }
}
