// 3D camera models, built from the makers' published drawings and dimensions (millimetres), or
// from photos of the outside. Simplified, and without any maker's logo or lettering.
// Front along +Z, up along +Y; the operator's left is +X.

import type { CameraBody } from '../../lib/bodies'
import { alexa35, alexaMiniLf, komodo } from './cinema3d'
import { inspire3, mavic3, mavicHead, mini2, mini2Head } from './drones3d'
import type { Kit } from './parts'
import { engCam, film16, tapeCam } from './shoulder3d'
import { fx3, gopro, osmoAction, r5 } from './stills3d'

/** lenses that are part of a camera: shown as the gimbal head or camera they sit in */
export function buildBuiltIn(k: Kit, lensId: string): boolean {
  if (lensId.startsWith('dji-mavic3')) mavicHead(k, k.root, 0, 0, 0)
  else if (lensId === 'dji-mini2-24') mini2Head(k, k.root, 0, 0, 0)
  else if (lensId === 'gopro-hero11-wide') gopro(k)
  else if (lensId === 'dji-osmo-action-wide') osmoAction(k)
  else return false
  return true
}

const LEGACY: Record<string, string> = { 'pro-drone': 'dji-mavic3-pro', 'cine-drone': 'dji-inspire3', 'fpv-action': 'gopro-hero11', cinewhoop: 'dji-osmo-action', 'heli-s35': 'red-komodo', 'heli-ff': 'arri-mini-lf', 'cinema-s35-43': 'arri-alexa35' }

/** where the picture is taken from: yaw and pitch in radians */
export const CAMERA_VIEW: Record<string, [number, number]> = {
  'sony-fx3': [-0.56, 0.26], 'canon-r5': [-0.52, 0.28], 'red-komodo': [0.75, 0.3], 'tape-composite': [0.72, 0.2], 'film-16-bw': [-1.07, 0.2],
  'dji-mavic3-pro': [0.62, 0.36], 'dji-inspire3': [0.62, 0.28], 'dji-mini2': [0.62, 0.36], 'gopro-hero11': [0.42, 0.22], 'dji-osmo-action': [0.42, 0.22],
}

export function buildCamera(k: Kit, body: CameraBody): void {
  switch (LEGACY[body.id] ?? body.id) {
    case 'dji-mavic3-pro': mavic3(k); break
    case 'dji-inspire3': inspire3(k); break
    case 'dji-mini2': mini2(k); break
    case 'gopro-hero11': gopro(k); break
    case 'dji-osmo-action': osmoAction(k); break
    case 'sony-fx3': fx3(k); break
    case 'canon-r5': r5(k); break
    case 'red-komodo': komodo(k); break
    case 'arri-mini-lf': alexaMiniLf(k); break
    case 'arri-alexa35': alexa35(k); break
    case 'film-16-bw': film16(k); break
    case 'tape-composite': tapeCam(k); break
    case 'eng-interlaced': engCam(k); break
    default: komodo(k)
  }
}
