// Camera platforms ("rigs"). Every number here is a physical property of the
// aircraft and its camera mount; the disturbance and flight simulations derive
// all motion from them instead of from hand-tuned noise amplitudes.
//
// References for the orders of magnitude:
//  - multirotor position-hold loops: ~0.5–1.5 rad/s natural frequency
//  - brushless gimbals: 10–30 Hz closed-loop bandwidth, 0.01–0.05° residual
//  - blade-pass frequencies: 5" FPV ~ 300–500 Hz, camera drones ~ 150–250 Hz,
//    2-blade helicopter main rotor 1/rev ≈ 6 Hz (2/rev ≈ 12 Hz "two-per")
//  - Dryden turbulence (MIL-F-8785C) for low altitude gusts

export type RigKind = 'virtual' | 'multirotor' | 'fpv' | 'heli' | 'handheld'

export interface RigSpec {
  id: string
  name: string
  kind: RigKind
  description: string
  /** what the chase view draws */
  model: 'quad-small' | 'quad' | 'octo' | 'fpv' | 'whoop' | 'heli' | 'none'
  // --- flight envelope ---------------------------------------------------
  /** m/s per speed mode [cine, normal, sport] */
  speeds: [number, number, number]
  climb: number // m/s
  descent: number // m/s
  accel: number // m/s² max horizontal
  /** velocity response time constant, s (how "floaty" the stick feels) */
  response: number
  yawRate: number // deg/s at full stick
  maxTilt: number // deg, airframe
  mass: number // kg
  /** frontal drag area × Cd, m² — how much wind pushes it */
  dragArea: number
  // --- position hold (wind rejection) --------------------------------------
  holdFreq: number // rad/s natural frequency of the position loop
  holdDamping: number
  /** GPS/vision hold wander, metres RMS */
  wander: number
  // --- camera mount --------------------------------------------------------
  /** 0 = hard mounted, 1 = 3-axis gimbal; 0.5 = 2-axis / EIS */
  stabilisation: number
  /** gimbal closed-loop bandwidth (Hz) */
  gimbalHz: number
  /** gimbal friction/backlash deadband, degrees */
  backlash: number
  /** fraction of airframe roll that reaches the image (horizon lock = 0) */
  rollLeak: number
  /** FPV camera uptilt, degrees */
  uptilt: number
  // --- vibration -----------------------------------------------------------
  /** blade-pass / rotor frequency, Hz */
  vibHz: number
  /** angular vibration at the airframe, degrees RMS */
  vibAmp: number
  /** vibration isolation (dampers) 0..1 */
  isolation: number
  /** handheld operator: tremor + breathing + reframing (degrees) */
  operator: number
  /** default gimbal pitch when flying, deg */
  defaultTilt: number
}

const base: Omit<RigSpec, 'id' | 'name' | 'kind' | 'description' | 'model'> = {
  speeds: [5, 12, 18], climb: 5, descent: 3, accel: 6, response: 0.6, yawRate: 90, maxTilt: 30, mass: 0.9, dragArea: 0.05,
  holdFreq: 1.1, holdDamping: 0.8, wander: 0.25, stabilisation: 1, gimbalHz: 18, backlash: 0.01, rollLeak: 0, uptilt: 0,
  vibHz: 180, vibAmp: 0.4, isolation: 0.9, operator: 0, defaultTilt: -12,
}

export const RIGS: RigSpec[] = [
  {
    ...base, id: 'virtual', name: 'Virtual Camera', kind: 'virtual', model: 'none',
    description: 'A mathematically perfect camera with no mass, no wind, no vibration. Flies like a smooth free-look camera.',
    speeds: [10, 40, 200], climb: 30, descent: 30, accel: 40, response: 0.35, yawRate: 70, stabilisation: 1, vibAmp: 0, wander: 0, dragArea: 0,
  },
  {
    ...base, id: 'toy-quad', name: 'Toy Camera Drone', kind: 'multirotor', model: 'quad-small',
    description: '~100 g toy quad with a fixed, unstabilised camera. Wanders in hover, wobbles with wind, jello from the props.',
    speeds: [2, 5, 8], climb: 2, descent: 1.5, accel: 4, response: 0.35, yawRate: 120, maxTilt: 25, mass: 0.1, dragArea: 0.008,
    holdFreq: 0.7, holdDamping: 0.45, wander: 1.4, stabilisation: 0.15, gimbalHz: 4, backlash: 0.25, rollLeak: 0.9,
    vibHz: 260, vibAmp: 1.6, isolation: 0.2, defaultTilt: -8,
  },
  {
    ...base, id: 'budget-quad', name: 'Budget GPS Drone (2-axis + EIS)', kind: 'multirotor', model: 'quad-small',
    description: 'Entry-level foldable with a 2-axis gimbal and electronic yaw stabilisation. Decent, but yaw twitches and wind shows.',
    speeds: [3, 8, 12], climb: 3, descent: 2, accel: 5, response: 0.45, yawRate: 80, maxTilt: 25, mass: 0.25, dragArea: 0.02,
    holdFreq: 0.9, holdDamping: 0.6, wander: 0.8, stabilisation: 0.85, gimbalHz: 10, backlash: 0.08, rollLeak: 0.15,
    vibHz: 220, vibAmp: 1.0, isolation: 0.55,
  },
  {
    ...base, id: 'mini-quad', name: 'Mini Drone · 3-axis (<250 g)', kind: 'multirotor', model: 'quad-small',
    description: 'Sub-250 g folding drone with a real 3-axis gimbal. Light enough that gusts push it around.',
    speeds: [3, 10, 16], climb: 4, descent: 3, accel: 6, response: 0.5, mass: 0.249, dragArea: 0.022,
    holdFreq: 1.0, holdDamping: 0.7, wander: 0.4, gimbalHz: 14, backlash: 0.02, vibHz: 230, vibAmp: 0.6,
  },
  {
    ...base, id: 'gimbal-pro', name: 'Pro Drone · 3-axis', kind: 'multirotor', model: 'quad',
    description: 'Prosumer 4/3" drone. Stable hover, gentle wind float, gimbal settles with tiny overshoot.',
    speeds: [3, 15, 21], climb: 6, descent: 6, accel: 7, response: 0.55, mass: 0.95, dragArea: 0.045,
  },
  {
    ...base, id: 'cine-octo', name: 'Heavy-Lift Cine Octocopter', kind: 'multirotor', model: 'octo',
    description: '15 kg octo with a cinema camera on a stabilised head. Heavy, slow to change direction, very stable.',
    speeds: [4, 12, 20], climb: 5, descent: 4, accel: 3.5, response: 1.0, yawRate: 45, maxTilt: 25, mass: 15, dragArea: 0.35,
    holdFreq: 0.8, holdDamping: 0.9, wander: 0.2, gimbalHz: 25, backlash: 0.005, vibHz: 95, vibAmp: 0.35, isolation: 0.95,
  },
  {
    ...base, id: 'fpv-cinewhoop', name: 'FPV Cinewhoop', kind: 'fpv', model: 'whoop',
    description: 'Ducted 3" FPV with a hard-mounted camera and in-camera stabilisation. Banks into turns, floaty, close-proximity.',
    speeds: [4, 10, 16], climb: 6, descent: 6, accel: 9, response: 0.35, yawRate: 220, maxTilt: 40, mass: 0.35, dragArea: 0.03,
    holdFreq: 0, holdDamping: 0.5, wander: 0, stabilisation: 0.55, gimbalHz: 6, backlash: 0, rollLeak: 0.35, uptilt: 10,
    vibHz: 320, vibAmp: 0.8, isolation: 0.6, defaultTilt: 0,
  },
  {
    ...base, id: 'fpv-freestyle', name: 'FPV Freestyle 5"', kind: 'fpv', model: 'fpv',
    description: 'Aggressive 5" quad, camera bolted to the frame at 30° uptilt. Every bank and punch shows in the image.',
    speeds: [10, 25, 40], climb: 15, descent: 12, accel: 25, response: 0.2, yawRate: 400, maxTilt: 65, mass: 0.65, dragArea: 0.025,
    holdFreq: 0, holdDamping: 0.4, wander: 0, stabilisation: 0, gimbalHz: 1, backlash: 0, rollLeak: 1, uptilt: 30,
    vibHz: 420, vibAmp: 1.4, isolation: 0.35, defaultTilt: 0,
  },
  {
    ...base, id: 'heli-gimbal', name: 'Helicopter · Stabilised Gimbal', kind: 'heli', model: 'heli',
    description: 'Gyro-stabilised nose gimbal on a twin-engine helicopter. Huge inertia, coordinated banking, faint 2-per-rev float.',
    speeds: [15, 45, 70], climb: 8, descent: 8, accel: 3, response: 1.6, yawRate: 20, maxTilt: 30, mass: 2500, dragArea: 2.5,
    holdFreq: 0.35, holdDamping: 0.6, wander: 1.5, stabilisation: 1, gimbalHz: 30, backlash: 0.003, vibHz: 12, vibAmp: 0.25, isolation: 0.97, defaultTilt: -15,
  },
  {
    ...base, id: 'heli-door', name: 'Helicopter · Doors-Off Handheld', kind: 'handheld', model: 'heli',
    description: 'Operator in the open door with a handheld camera. Rotor shudder, breathing, organic reframing.',
    speeds: [15, 40, 60], climb: 8, descent: 8, accel: 3, response: 1.6, yawRate: 20, maxTilt: 30, mass: 2500, dragArea: 2.5,
    holdFreq: 0.35, holdDamping: 0.6, wander: 1.5, stabilisation: 0.2, gimbalHz: 3, backlash: 0, rollLeak: 0.25, vibHz: 12, vibAmp: 0.35, isolation: 0.5,
    operator: 0.6, defaultTilt: -15,
  },
]

export function getRig(id: string): RigSpec {
  return RIGS.find(r => r.id === id) ?? RIGS.find(r => r.id === 'gimbal-pro')!
}

/** Old projects stored a noise-profile id; map it to the nearest rig. */
export const LEGACY_SHAKE_TO_RIG: Record<string, string> = {
  none: 'virtual', 'drone-compact': 'mini-quad', 'drone-pro': 'gimbal-pro', 'drone-cine': 'cine-octo',
  'fpv-cinewhoop': 'fpv-cinewhoop', 'fpv-freestyle': 'fpv-freestyle', 'heli-gimbal': 'heli-gimbal', 'heli-door': 'heli-door',
  'heli-steadicam': 'heli-gimbal', plane: 'heli-door', toy: 'toy-quad', budget: 'budget-quad',
}
