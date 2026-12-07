// Curated locations with dense Google Photorealistic 3D Tiles coverage.
// pose = a good opening camera; subject = what the quick presets orbit.

export interface Location {
  id: string
  name: string
  region: string
  subject: { lon: number; lat: number; alt: number }
  pose: { lon: number; lat: number; alt: number; heading: number; pitch: number }
}

const L = (
  id: string, name: string, region: string,
  s: [number, number, number], p: [number, number, number, number, number],
): Location => ({ id, name, region, subject: { lon: s[0], lat: s[1], alt: s[2] }, pose: { lon: p[0], lat: p[1], alt: p[2], heading: p[3], pitch: p[4] } })

export const LOCATIONS: Location[] = [
  L('nyc-midtown', 'Midtown Manhattan', 'New York, USA', [-73.9857, 40.7484, 220], [-73.9655, 40.7300, 520, -35, -14]),
  L('nyc-lower', 'Lower Manhattan & Harbor', 'New York, USA', [-74.0134, 40.7127, 300], [-74.0440, 40.6890, 420, 40, -10]),
  L('sf-ggb', 'Golden Gate Bridge', 'San Francisco, USA', [-122.4783, 37.8199, 80], [-122.4650, 37.8050, 260, -40, -8]),
  L('chicago', 'Chicago Loop', 'Illinois, USA', [-87.6359, 41.8789, 250], [-87.6050, 41.8700, 450, -70, -12]),
  L('vegas', 'Las Vegas Strip', 'Nevada, USA', [-115.1728, 36.1126, 640], [-115.1500, 36.0950, 950, -45, -12]),
  L('gcanyon', 'Grand Canyon South Rim', 'Arizona, USA', [-112.1129, 36.0600, 1500], [-112.1300, 36.0450, 2350, 20, -12]),
  L('yosemite', 'Yosemite Valley', 'California, USA', [-119.6330, 37.7460, 1600], [-119.6800, 37.7180, 2100, 60, -8]),
  L('monument', 'Monument Valley', 'Utah, USA', [-110.1120, 36.9980, 1700], [-110.1150, 36.9750, 1820, 5, -4]),
  L('hollywood', 'Downtown Los Angeles', 'California, USA', [-118.2537, 34.0510, 200], [-118.2300, 34.0350, 420, -50, -10]),
  L('london', 'Thames & Westminster', 'London, UK', [-0.1246, 51.5007, 70], [-0.1100, 51.4930, 220, -55, -9]),
  L('paris', 'Eiffel Tower', 'Paris, France', [2.2945, 48.8584, 200], [2.3050, 48.8520, 260, -50, -8]),
  L('rome', 'Colosseum', 'Rome, Italy', [12.4922, 41.8902, 70], [12.4980, 41.8870, 200, -55, -18]),
  L('venice', 'Venice Grand Canal', 'Venice, Italy', [12.3358, 45.4380, 40], [12.3420, 45.4300, 220, -30, -14]),
  L('barcelona', 'Sagrada Família', 'Barcelona, Spain', [2.1744, 41.4036, 210], [2.1800, 41.3990, 300, -45, -12]),
  L('matterhorn', 'Matterhorn', 'Zermatt, Switzerland', [7.6586, 45.9763, 4478], [7.7200, 45.9900, 3900, -110, 3]),
  L('dubai', 'Burj Khalifa', 'Dubai, UAE', [55.2744, 25.1972, 500], [55.2900, 25.1850, 450, -50, 2]),
  L('tokyo', 'Shinjuku Skyline', 'Tokyo, Japan', [139.6917, 35.6895, 280], [139.7100, 35.6800, 420, -60, -8]),
  L('fuji', 'Mount Fuji', 'Shizuoka, Japan', [138.7274, 35.3606, 3776], [138.6340, 35.5000, 2500, 150, -4]),
  L('hongkong', 'Victoria Harbour', 'Hong Kong', [114.1694, 22.2850, 150], [114.1750, 22.2990, 280, 190, -8]),
  L('singapore', 'Marina Bay', 'Singapore', [103.8607, 1.2834, 220], [103.8700, 1.2780, 260, -55, -6]),
  L('sydney', 'Sydney Opera House', 'Sydney, Australia', [151.2153, -33.8568, 40], [151.2250, -33.8500, 220, -125, -10]),
  L('rio', 'Christ the Redeemer', 'Rio de Janeiro, Brazil', [-43.2105, -22.9519, 720], [-43.2000, -22.9450, 760, -125, -4]),
  L('capetown', 'Table Mountain', 'Cape Town, South Africa', [18.4039, -33.9628, 1080], [18.4300, -33.9100, 750, -150, -2]),
  L('iceland', 'Reykjavík Hallgrímskirkja', 'Reykjavík, Iceland', [-21.9266, 64.1417, 120], [-21.9150, 64.1460, 220, -120, -14]),
]
