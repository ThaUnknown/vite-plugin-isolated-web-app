import { expect, test } from 'vitest'

test('the document uses the isolated-app: scheme', () => {
  expect(location.protocol).toBe('isolated-app:')
})

test('the document is cross-origin isolated', () => {
  expect(crossOriginIsolated).toBe(true)
})

test('Trusted Types block raw HTML strings', () => {
  const element = document.createElement('div')
  expect(() => {
    element.innerHTML = '<b>blocked</b>'
  }).toThrow(/TrustedHTML/)
})
