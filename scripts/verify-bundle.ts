import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { build } from 'vite'

import { IsolatedWebAppChrome } from '../src/chrome.ts'

const outDir = join(import.meta.dirname, '../dist-demo')
await build({ configFile: join(import.meta.dirname, '../vite.config.ts'), logLevel: 'warn' })

const files = readdirSync(outDir, { recursive: true })
console.log(`Build output: ${files.join(', ')}`)
if (files.length !== 1 || files[0] !== 'app.swbn') throw new Error('The build output must contain only app.swbn.')

const chrome = await IsolatedWebAppChrome.launch({ browser: 'chrome', bundleFile: join(outDir, 'app.swbn') }, console.warn)
try {
  const page = await chrome.openWindow()
  await page.waitForFunction(() => document.getElementById('features')?.childElementCount === 3, { timeout: 10_000 })
  const text = await page.evaluate(() => document.body.innerText)
  console.log(`App ${chrome.appOrigin} shows:\n${text}`)
  const expected = [
    'This code runs in an Isolated Web App.',
    'Cross-origin isolation: available',
    'Direct Sockets: available',
    'Controlled Frame: available'
  ]
  const missing = expected.filter((line) => !text.includes(line))
  if (missing.length) throw new Error(`The app does not show: ${missing.join(' | ')}`)
  console.log('The signed web bundle works.')
} finally {
  await chrome.close()
}
