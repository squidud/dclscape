// How real cameras turn light into colour, measured from their own pictures.
//
// Each look was fitted to pairs of the same photo: the plain sensor data and the
// finished picture the camera itself saved (public-domain samples from
// raw.pixls.us). No camera maker's file, profile or LUT is in here, only the
// numbers below. Tested on photos the fit had not seen, the Sony FX and DJI Mini 2
// looks land closer to the camera's own picture on average than ACES or AgX do.
//
// Order: colour matrix (rows sum to 1, so grey stays grey) -> tone curve per
// channel over stops from 18% grey, giving sRGB code values -> hue turn, saturation
// and lightness per hue in OKLab (12 hues, 30 degrees apart, from red-pink at 0).
// The shaders that apply it: CameraPass.ts and native/engine/src/camera.wgsl.

export type LookId = 'dji' | 'mavic3' | 'mini2' | 'action' | 'fx' | 'canon'

export interface CameraLook {
  name: string
  basis: string
  /** off-diagonal matrix entries: r<-g, r<-b, g<-r, g<-b, b<-r, b<-g */
  matrix: number[]
  /** sRGB code value at LOOK_STOPS */
  curve: number[]
  /** per hue: turn (radians), ln(saturation), lightness added per unit of chroma */
  hues: number[]
}

/** curve knots, stops from 18% grey */
export const LOOK_STOPS = [-9, -7, -5.5, -4.5, -3.5, -2.5, -1.5, -0.5, 0.5, 1.5, 2.5, 4.5]

export const LOOKS: Record<LookId, CameraLook> = {
  dji: {
    name: 'DJI (general)', basis: 'Measured from 8 photos by 7 DJI cameras.',
    matrix: [0.0118, -0.0209, -0.0365, -0.0337, 0.0002, -0.0297],
    curve: [0.0, 0.0121, 0.0275, 0.0314, 0.0659, 0.105, 0.1928, 0.3433, 0.5433, 0.7328, 0.9107, 1.0001],
    hues: [
      -0.0369, 0.0317, -0.0006,
      -0.0086, 0.0479, -0.0148,
      0.0388, 0.0277, -0.0299,
      0.0347, 0.0564, -0.0177,
      -0.0151, 0.1316, 0.025,
      -0.0427, 0.2808, 0.0979,
      -0.0308, 0.3123, 0.1177,
      0.0314, 0.1023, 0.0681,
      0.0367, 0.0986, 0.0205,
      -0.0029, 0.0726, 0.0096,
      -0.0267, 0.0388, 0.0074,
      -0.039, 0.0233, 0.0055,
    ],
  },
  mavic3: {
    name: 'DJI Mavic 3', basis: 'Measured from 2 photos by Mavic 3 series cameras.',
    matrix: [-0.021, -0.0504, -0.0426, -0.0518, -0.0041, -0.0288],
    curve: [0.0, 0.012, 0.0274, 0.0524, 0.1035, 0.1438, 0.2399, 0.372, 0.5539, 0.6981, 0.8834, 1.0001],
    hues: [
      -0.0128, 0.0025, -0.0061,
      -0.0074, 0.0145, -0.0081,
      -0.007, 0.0525, -0.0046,
      -0.021, 0.1402, 0.0138,
      -0.0377, 0.2759, 0.0523,
      -0.0499, 0.381, 0.1064,
      -0.0533, 0.4054, 0.1078,
      -0.0082, 0.2607, 0.0487,
      0.0248, 0.1945, -0.0023,
      0.017, 0.1015, -0.0118,
      -0.0007, 0.0381, -0.0086,
      -0.0119, 0.0084, -0.0055,
    ],
  },
  mini2: {
    name: 'DJI Mini 2', basis: 'Measured from 2 Mini 2 photos.',
    matrix: [0.0324, 0.0251, -0.0075, -0.0152, -0.0047, -0.018],
    curve: [0.0, 0.0121, 0.0275, 0.032, 0.0617, 0.1001, 0.1836, 0.3353, 0.5466, 0.7532, 0.9101, 1.0],
    hues: [
      -0.0266, 0.0259, -0.0046,
      0.0033, 0.0238, -0.015,
      0.0379, 0.0174, -0.0217,
      0.0284, 0.0481, -0.0107,
      -0.0191, 0.1138, 0.0245,
      -0.0369, 0.2083, 0.0676,
      -0.0163, 0.2053, 0.0832,
      0.0264, 0.0738, 0.0657,
      0.0346, 0.0229, 0.0407,
      0.0036, 0.0396, 0.0168,
      -0.0225, 0.0354, 0.0063,
      -0.0342, 0.0266, 0.0018,
    ],
  },
  action: {
    name: 'DJI Osmo Action', basis: 'Measured from 1 Osmo Action photo.',
    matrix: [0.009, -0.0096, -0.0196, -0.0156, -0.0003, -0.0144],
    curve: [0.0, 0.0121, 0.0275, 0.0317, 0.0632, 0.1055, 0.2023, 0.35, 0.5335, 0.7302, 0.9205, 1.0],
    hues: [
      -0.0274, 0.0263, -0.0046,
      -0.0022, 0.0303, -0.0162,
      0.0256, 0.0263, -0.0234,
      0.0226, 0.0462, -0.007,
      -0.0081, 0.1043, 0.0298,
      -0.0285, 0.2129, 0.0702,
      -0.0166, 0.2316, 0.0824,
      0.0174, 0.1452, 0.0597,
      0.0274, 0.1052, 0.0306,
      0.0022, 0.0695, 0.0146,
      -0.0219, 0.0383, 0.0068,
      -0.0336, 0.0243, 0.0025,
    ],
  },
  fx: {
    name: 'Sony FX', basis: 'Measured from 4 photos by the Sony FX2, FX3 and FX30.',
    matrix: [-0.0109, 0.0213, -0.0171, 0.0339, 0.0234, -0.0101],
    curve: [0.0, 0.0115, 0.0149, 0.0382, 0.0769, 0.1449, 0.2511, 0.3908, 0.5779, 0.7522, 0.9091, 1.0003],
    hues: [
      -0.026, 0.0351, 0.0492,
      -0.0172, 0.0387, 0.0186,
      -0.0148, -0.0357, -0.0183,
      -0.0132, -0.0224, -0.0532,
      0.0042, 0.1437, -0.0687,
      -0.0042, 0.1499, -0.0532,
      -0.0085, 0.0874, -0.0247,
      -0.0072, -0.0017, 0.0056,
      -0.0078, -0.0936, 0.033,
      -0.0124, -0.1499, 0.0471,
      -0.0164, -0.1072, 0.0481,
      -0.0218, -0.0303, 0.0505,
    ],
  },
  canon: {
    name: 'Canon EOS R5', basis: 'Measured from 1 EOS R5 photo.',
    matrix: [-0.019, -0.0075, -0.0238, 0.0212, 0.0132, 0.0136],
    curve: [0.0, 0.0121, 0.0238, 0.0238, 0.0505, 0.1, 0.203, 0.3645, 0.5712, 0.7818, 0.9359, 1.0],
    hues: [
      0.0054, 0.029, 0.0265,
      -0.0046, 0.0398, 0.0282,
      -0.0347, 0.0219, 0.003,
      -0.0226, -0.0063, -0.0109,
      0.0377, 0.0187, -0.0024,
      0.0634, 0.0496, 0.008,
      0.0495, 0.0398, 0.0092,
      0.0269, 0.0187, 0.0083,
      0.0094, -0.0001, 0.0091,
      0.0006, -0.0098, 0.0118,
      0.001, -0.0037, 0.0133,
      0.0047, 0.0111, 0.0185,
    ],
  },
}

const packed = new Map<LookId, Float32Array>()
export function packedLook(id: LookId): Float32Array {
  let a = packed.get(id)
  if (a == null) packed.set(id, a = packLook(LOOKS[id]))
  return a
}

/** the look as 18 vec4 for the shaders: 3 matrix rows, 3 curve (12 knots), 12 hues */
export function packLook(l: CameraLook): Float32Array {
  const a = new Float32Array(72)
  const m = l.matrix
  a.set([1 - m[0] - m[1], m[0], m[1], 0, m[2], 1 - m[2] - m[3], m[3], 0, m[4], m[5], 1 - m[4] - m[5], 0], 0)
  a.set(l.curve, 12)
  for (let i = 0; i < 12; i++) a.set(l.hues.slice(i * 3, i * 3 + 3), 24 + i * 4)
  return a
}
