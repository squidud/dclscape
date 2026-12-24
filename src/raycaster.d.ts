// set by three-mesh-bvh's faster raycast: stop at the nearest hit
import 'three'

declare module 'three' {
  interface Raycaster { firstHitOnly?: boolean }
}
