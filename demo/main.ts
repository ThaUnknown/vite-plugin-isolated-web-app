import { helloWorld } from './hello.ts'

document.getElementById('greeting')?.replaceChildren(helloWorld())

// IWA APIs exist even when the Permissions Policy blocks them.
const { featurePolicy } = document as Document & { featurePolicy: { allowsFeature: (feature: string) => boolean } }
const features = {
  'Cross-origin isolation': crossOriginIsolated,
  'Direct Sockets': featurePolicy.allowsFeature('direct-sockets'),
  'Controlled Frame': featurePolicy.allowsFeature('controlled-frame')
}
const items = Object.entries(features).map(([name, available]) => {
  const item = document.createElement('li')
  item.textContent = `${name}: ${available ? 'available' : 'not available'}`
  return item
})
document.getElementById('features')?.append(...items)
