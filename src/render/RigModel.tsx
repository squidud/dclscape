// Procedural aircraft shown in the chase (third-person) view. Built from
// primitives so it costs nothing to load; lit by the atmosphere's
// post-process lighting like the rest of the world (albedo materials).

import { useFrame } from '@react-three/fiber'
import { useMemo, useRef, type FC } from 'react'
import { BoxGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial, Quaternion, SphereGeometry, Vector3 } from 'three'

import { useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { getRig, type RigSpec } from '../sim/rigs'
import { flight } from '../sim/flight'
import { enu } from '../lib/geo'

const DEG = Math.PI / 180

function buildModel(model: RigSpec['model']): { group: Group; rotors: Mesh[]; size: number } {
  const g = new Group()
  const rotors: Mesh[] = []
  const dark = new MeshBasicMaterial({ color: 0x1b1d22 })
  const grey = new MeshBasicMaterial({ color: 0x6d737c })
  const light = new MeshBasicMaterial({ color: 0xd9dde3 })
  const accent = new MeshBasicMaterial({ color: 0xff9a2e })
  const disc = new MeshBasicMaterial({ color: 0x2a2d33, transparent: true, opacity: 0.35, depthWrite: false })
  const add = (geo: BoxGeometry | CylinderGeometry | SphereGeometry, mat: MeshBasicMaterial, x: number, y: number, z: number, rx = 0, rz = 0): Mesh => {
    const m = new Mesh(geo, mat)
    m.position.set(x, y, z)
    m.rotation.set(rx, 0, rz)
    g.add(m)
    return m
  }
  // model space: x right, y up, -z forward (camera convention); 1 unit = 1 m
  let size = 0.5
  const quad = (span: number, armW: number, bodyW: number, bodyL: number, propR: number, n = 4, bodyMat = grey): void => {
    add(new BoxGeometry(bodyW, bodyW * 0.45, bodyL), bodyMat, 0, 0, 0)
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.PI / n
      const x = Math.cos(a) * span / 2, z = Math.sin(a) * span / 2
      const arm = add(new BoxGeometry(span / 2, armW, armW), dark, x / 2, 0, z / 2)
      arm.rotation.y = -a
      add(new CylinderGeometry(armW * 0.9, armW * 0.9, armW * 1.8, 10), dark, x, armW * 0.8, z)
      rotors.push(add(new CylinderGeometry(propR, propR, 0.004, 24), disc, x, armW * 1.8, z))
    }
    // gimbal + camera under the nose
    add(new BoxGeometry(bodyW * 0.35, bodyW * 0.3, bodyW * 0.35), dark, 0, -bodyW * 0.35, -bodyL * 0.45)
    add(new BoxGeometry(bodyW * 0.15, bodyW * 0.06, bodyW * 0.05), accent, 0, bodyW * 0.25, bodyL * 0.5)
    size = span
  }
  switch (model) {
    case 'quad-small': quad(0.3, 0.018, 0.08, 0.14, 0.07); break
    case 'quad': quad(0.45, 0.022, 0.11, 0.22, 0.12); break
    case 'octo': quad(1.6, 0.04, 0.35, 0.35, 0.33, 8, light); break
    case 'whoop': {
      quad(0.18, 0.015, 0.06, 0.09, 0.07)
      // prop ducts
      for (const r of rotors) {
        const duct = new Mesh(new CylinderGeometry(0.078, 0.078, 0.025, 20, 1, true), dark)
        duct.position.copy(r.position)
        g.add(duct)
      }
      break
    }
    case 'fpv': quad(0.24, 0.02, 0.05, 0.12, 0.065, 4, dark); break
    case 'heli': {
      add(new SphereGeometry(1.3, 20, 14), light, 0, 0, -0.8).scale.set(1, 0.9, 1.9)
      add(new BoxGeometry(0.35, 0.35, 6), light, 0, 0.35, 4)
      add(new BoxGeometry(0.06, 1.2, 0.6), light, 0, 0.9, 6.8)
      add(new BoxGeometry(2.4, 0.1, 0.2), dark, 0, -1.35, -0.6)
      add(new SphereGeometry(0.35, 12, 10), dark, 0, -0.9, -3.1) // nose gimbal ball
      const skid = new BoxGeometry(0.08, 0.08, 3.4)
      add(skid, dark, -1.0, -1.5, -0.6)
      add(skid, dark, 1.0, -1.5, -0.6)
      add(new CylinderGeometry(0.12, 0.12, 0.6, 10), dark, 0, 1.35, -0.6)
      rotors.push(add(new CylinderGeometry(5.5, 5.5, 0.01, 40), disc, 0, 1.65, -0.6))
      rotors.push(add(new CylinderGeometry(0.75, 0.75, 0.01, 20), disc, 0.12, 0.9, 6.8, 0, Math.PI / 2))
      size = 12
      break
    }
    default: break
  }
  return { group: g, rotors, size }
}

export const chaseInfo = { size: 0.5 }

const _q = new Quaternion()
const _q2 = new Quaternion()
const _x = new Vector3(1, 0, 0)
const _z = new Vector3(0, 0, 1)
const _y = new Vector3(0, 1, 0)

export const RigModel: FC = () => {
  const rigId = useStore(s => s.project.rigId)
  const viewMode = useStore(s => s.ui.viewMode)
  const rig = getRig(rigId)
  const built = useMemo(() => buildModel(rig.model), [rig.model])
  const holder = useRef<Group>(null)
  chaseInfo.size = built.size

  useFrame((_s, dt) => {
    const h = holder.current
    if (h == null || runtime.rig == null) return
    h.visible = viewMode === 'chase' && !runtime.exportMode && rig.model !== 'none'
    if (!h.visible) return
    const r = runtime.rig
    h.position.copy(r.position)
    // ENU frame → heading → airframe pitch/bank
    const { east, north, up } = enu(r.position)
    const m = h.matrix
    // basis: x = east, y = up, z = south (so -z = north)
    m.makeBasis(east, up, north.clone().negate())
    h.quaternion.setFromRotationMatrix(m)
    _q.setFromAxisAngle(_y, -flight.heading * DEG)
    h.quaternion.multiply(_q)
    _q2.setFromAxisAngle(_x, -flight.airPitch)
    h.quaternion.multiply(_q2)
    _q2.setFromAxisAngle(_z, -flight.airBank)
    h.quaternion.multiply(_q2)
    for (const rot of built.rotors) rot.rotation.y += dt * 40
  })

  return (
    <group ref={holder} visible={false}>
      <primitive object={built.group} />
    </group>
  )
}
