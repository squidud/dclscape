// Which side of the road people drive on. Boxes of [west, south, east, north] in degrees: a place is on the left when
// it is in one of LEFT and in none of RIGHT (the neighbours those boxes also cover).
type Box = [number, number, number, number]

const LEFT: Box[] = [
  // Europe
  [-11, 49.8, 2, 61], [-2.75, 49.1, -1.95, 49.77], // Britain and Ireland, the Channel Islands
  [14.1, 35.75, 14.65, 36.1], [32.2, 34.5, 34.65, 35.75], // Malta, Cyprus
  // East and South-East Asia
  [122.8, 24, 146, 45.6], // Japan
  [113.82, 22.13, 114.45, 22.43], [113.965, 22.43, 114.45, 22.51], // Hong Kong (not Shenzhen)
  [113.53, 22.17, 113.57, 22.2165], [113.55, 22.105, 113.6, 22.17], // Macau (not Zhuhai)
  [97.3, 5.6, 105.7, 20.44], // Thailand
  [95, -11, 120, 7.4], [120, -11.2, 141.02, 4.7], // Malaysia, Singapore, Brunei, Indonesia, Timor-Leste
  // South Asia
  [68, 5.5, 92.4, 37.1], [61.8, 24, 68, 29.3], [66.3, 29.3, 68, 31.5], // India, Sri Lanka, Nepal, Bhutan, Bangladesh, Pakistan
  [92.4, 22, 93.4, 28], [93.4, 23.9, 94.3, 28], [94.3, 25.5, 95.2, 28], [95.2, 26.8, 97.4, 29.4], // north-east India
  [92.2, 6.7, 94, 13.8], [72.5, -0.8, 73.9, 7.2], // the Andaman and Nicobar Islands, the Maldives
  // Oceania
  [112, -45, 159.5, -9], [141, -12, 163, 0], [165.5, -53, 179.9, -28.5], // Australia, Papua New Guinea and the Solomon Islands, New Zealand
  [176.8, -21, 180, -12], [-180, -21, -178.2, -12], [-172.9, -14.1, -171.3, -13.3], [-176, -22, -173.5, -15], [-166, -22, -157, -8], // Fiji, Samoa, Tonga, the Cook Islands
  // Africa
  [29.6, -1.47, 41.9, 4.4], [30.9, -4.7, 41.9, -1.47], [29.55, -11.8, 40.6, -4.5], // Kenya and Uganda, Tanzania
  [28.3, -13.2, 41, -8.2], [24, -13.2, 28.3, -12.2], [22, -17.4, 41, -13.2], [11.7, -35, 41, -17.4], // Zambia, Malawi, Mozambique and all south of them
  [57.2, -20.6, 57.9, -19.9], [55.1, -4.9, 56.1, -4.1], [-5.85, -16.05, -5.6, -15.85], // Mauritius, the Seychelles, Saint Helena
  // the Americas
  [-79.4, 23.2, -74, 27.4], [-75.5, 20.85, -72.6, 23.2], [-72.6, 21, -71, 22.1], [-65, 32.2, -64.6, 32.45], // the Bahamas, Turks and Caicos, Bermuda
  [-78.5, 17.6, -76.1, 18.6], [-81.5, 19.2, -79.7, 19.8], [-65.1, 17.6, -64.2, 18.8], // Jamaica, the Cayman and the Virgin Islands
  [-63.2, 18.145, -62.9, 18.35], [-62.9, 17.05, -62.5, 17.45], [-62, 16.95, -61.6, 17.75], [-62.3, 16.65, -62.1, 16.85], // Anguilla, Saint Kitts and Nevis, Antigua, Montserrat
  [-61.5, 15.18, -61.2, 15.66], [-61.1, 13.7, -60.85, 14.12], [-61.85, 11.95, -61.1, 13.4], [-59.7, 13, -59.4, 13.4], [-61.95, 10.02, -60.45, 11.4], // Dominica, Saint Lucia, Saint Vincent and Grenada, Barbados, Trinidad and Tobago
  [-59.8, 1.9, -54.6, 5.2], [-59.8, 5.2, -54.1, 8.4], [-61.5, -52.5, -57.6, -51], // Guyana and Suriname, the Falkland Islands
]
const RIGHT: Box[] = [
  [0.5, 49.8, 1.45, 50.4], [1.45, 49.8, 3, 51.05], // France
  [124, 34.75, 129.65, 43], [124, 33, 128.6, 34.75], [129.65, 37.4, 131, 43], [129.65, 41.5, 138.9, 60], // Korea, China and Russia
  [102.55, 10, 107.7, 14.33], // Cambodia and Vietnam
  [100.6, 19.6, 108, 23], [101.3, 17.958, 103.2, 19.6], [103.2, 18.42, 108, 19.6], [104.79, 15.6, 108, 17.9], [105.65, 14.3, 108, 15.6], // Laos
  [94.1, 9.9, 98.55, 17.9], [98.55, 10.6, 98.85, 13.6], // Myanmar
  [119.2, 4.55, 127, 20], // the Philippines
  [60, 31.7, 69.3, 38], [69.3, 33, 70, 38], [70, 34, 70.9, 38], [70.9, 35, 71.6, 38], // Afghanistan
  [79.5, 31.2, 110, 37.2], [82, 30.1, 110, 31.2], [85.3, 28.55, 94, 30.1], // Tibet
  [29, 1.3, 30.7, 3], // Congo
]

export function drivesOnLeft(lon: number, lat: number): boolean {
  const isIn = ([w, s, e, n]: Box): boolean => lon >= w && lon <= e && lat >= s && lat <= n
  return LEFT.some(isIn) && !RIGHT.some(isIn)
}
