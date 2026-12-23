// TEST ONLY (dev server): the sky and ground a window mirrors when what it faces isn't on screen.
// A small map of every direction (64 x 32, east-north-up), drawn from the app's own atmosphere each frame,
// so a reflection no longer depends on how much sky the camera happens to see.
import { Color, Float32BufferAttribute, HalfFloatType, LinearFilter, Matrix3, Mesh, PlaneGeometry, RepeatWrapping, Scene, Uniform, WebGLRenderTarget, type Camera, type Data3DTexture, type Matrix4, type Texture, type Vector3, type WebGLRenderer } from 'three'
import { SkyMaterial } from '@takram/three-atmosphere'

export interface SkySource {
  irradianceTexture: Texture | null; scatteringTexture: Data3DTexture | null; transmittanceTexture: Texture | null
  singleMieScatteringTexture: Data3DTexture | null; higherOrderScatteringTexture: Data3DTexture | null
  worldToECEFMatrix: Matrix4; sunDirection: Vector3
}

export class GlassSky {
  readonly target = new WebGLRenderTarget(64, 32, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter, wrapS: RepeatWrapping })
  private readonly mat = new SkyMaterial({ sun: false, moon: false, ground: true, groundAlbedo: new Color(0.13, 0.13, 0.13) })
  private readonly scene = new Scene()

  constructor() {
    // the plain sky shader, fed with map directions in place of camera rays
    this.mat.vertexShader = `precision highp float; precision highp sampler3D;
      uniform vec3 cameraPosition; uniform mat4 worldToECEFMatrix; uniform vec3 altitudeCorrection; uniform mat3 enuToWorld;
      layout(location = 0) in vec3 position; in vec3 dir; out vec2 vUv; out vec3 vCameraPosition; out vec3 vRayDirection;
      void main() { vUv = position.xy + .5; vCameraPosition = ((worldToECEFMatrix * vec4(cameraPosition, 1.)).xyz + altitudeCorrection) * METER_TO_LENGTH_UNIT;
        vRayDirection = (worldToECEFMatrix * vec4(enuToWorld * dir, 0.)).xyz; gl_Position = vec4(position.xy * 2., 1., 1.); }`
    ;(this.mat.uniforms as Record<string, Uniform<unknown>>).enuToWorld = new Uniform(new Matrix3())
    this.mat.depthTest = false
    const g = new PlaneGeometry(1, 1, 64, 32), p = g.getAttribute('position'), d: number[] = []
    for (let i = 0; i < p.count; i++) { const az = p.getX(i) * 2 * Math.PI, el = p.getY(i) * Math.PI; d.push(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)) }
    g.setAttribute('dir', new Float32BufferAttribute(d, 3))
    const q = new Mesh(g, this.mat); q.frustumCulled = false; this.scene.add(q)
  }

  /** enuToWorld: the frame the map's directions are in */
  render(gl: WebGLRenderer, cam: Camera, s: SkySource, enuToWorld: Matrix3): boolean {
    if (s.irradianceTexture == null || s.scatteringTexture == null || s.transmittanceTexture == null) return false
    const m = this.mat
    m.irradianceTexture = s.irradianceTexture; m.scatteringTexture = s.scatteringTexture; m.transmittanceTexture = s.transmittanceTexture
    m.singleMieScatteringTexture = s.singleMieScatteringTexture; m.higherOrderScatteringTexture = s.higherOrderScatteringTexture
    m.uniforms.worldToECEFMatrix.value.copy(s.worldToECEFMatrix)
    m.uniforms.sunDirection.value.copy(s.sunDirection)
    ;(m.uniforms as unknown as { enuToWorld: Uniform<Matrix3> }).enuToWorld.value.copy(enuToWorld)
    const t = gl.getRenderTarget()
    gl.setRenderTarget(this.target); gl.render(this.scene, cam); gl.setRenderTarget(t)
    return true
  }

  dispose(): void { this.target.dispose(); this.mat.dispose(); (this.scene.children[0] as Mesh).geometry.dispose() }
}
