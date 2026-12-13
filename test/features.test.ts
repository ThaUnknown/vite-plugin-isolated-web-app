import { expect, test } from 'vitest'

test('the Permissions Policy allows Direct Sockets', () => {
  // `TCPSocket` exists even when the policy blocks it.
  const { featurePolicy } = document as Document & { featurePolicy: { allowsFeature: (feature: string) => boolean } }
  expect(featurePolicy.allowsFeature('direct-sockets')).toBe(true)
})

test('Controlled Frame is available', () => {
  expect(document.createElement('controlledframe').constructor.name).toBe('HTMLControlledFrameElement')
})
