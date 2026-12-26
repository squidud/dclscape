// Hand-picked places with good 3D coverage on Google Photorealistic 3D Tiles.
// pose = a good opening camera (heights above the ellipsoid, measured on the map);
// subject = what the quick presets orbit. Photos are Wikimedia Commons files with a
// free licence: the photographer and licence go with every use (LocationsTab.tsx).

export type Theme = 'skyline' | 'landmark' | 'nature' | 'coast' | 'historic'

export interface Photo {
  src: string
  /** its file name on Wikimedia Commons */
  file?: string
  artist?: string
  license?: string
  licenseUrl?: string
  /** the page that says all about it */
  page?: string
}

export interface Location {
  id: string
  name: string
  region: string
  theme: Theme
  subject: { lon: number; lat: number; alt: number }
  pose: { lon: number; lat: number; alt: number; heading: number; pitch: number }
  /** its Wikipedia page */
  wiki: string
  photo: Photo
}

/** where a Creative Commons licence is written down */
export function licenseUrl(license: string): string | undefined {
  const m = license.match(/^CC (BY(?:-SA)?) (\d\.\d)(?: (\w\w))?$/)
  if (m != null) return `https://creativecommons.org/licenses/${m[1].toLowerCase()}/${m[2]}/${m[3] != null ? `${m[3]}/` : ''}`
  return license === 'CC0' ? 'https://creativecommons.org/publicdomain/zero/1.0/' : undefined
}

const L = (
  id: string, name: string, region: string, theme: Theme,
  s: [number, number, number], p: [number, number, number, number, number],
  wiki: string, file: string, artist: string, license: string,
): Location => {
  const bare = file.split('/')[2]
  return {
    id, name, region, theme, wiki,
    subject: { lon: s[0], lat: s[1], alt: s[2] }, pose: { lon: p[0], lat: p[1], alt: p[2], heading: p[3], pitch: p[4] },
    photo: { src: `https://thumb.wikimedia.org/wikipedia/commons/thumb/${file}/330px-${bare}${bare.endsWith('.svg') ? '.png' : ''}`, artist, license, licenseUrl: licenseUrl(license), page: `https://commons.wikimedia.org/wiki/File:${bare}` },
  }
}

export const LOCATIONS: Location[] = [
  L('nyc-midtown', 'Midtown Manhattan', 'New York, USA', 'skyline', [-73.9857, 40.7484, 220], [-73.9655, 40.73, 520, -35, -14],
    'Empire State Building', '7/7a/View_of_Empire_State_Building_from_Rockefeller_Center_New_York_City_dllu_%28cropped%29.jpg', 'Dllu', 'CC BY-SA 4.0'),
  L('nyc-lower', 'Lower Manhattan & Harbor', 'New York, USA', 'skyline', [-74.0134, 40.7127, 300], [-74.044, 40.689, 420, 40, -10],
    'One World Trade Center', 'd/dc/NYC_Downtown_Manhattan_Skyline_seen_from_Paulus_Hook_2019-12-20_IMG_7347_FRD.jpg', 'Fred Hsu on en.wikipedia', 'CC BY-SA 4.0'),
  L('liberty', 'Statue of Liberty', 'New York, USA', 'landmark', [-74.0444, 40.6892, 19], [-74.0422, 40.6862, 59, -30, -6],
    'Statue of Liberty', '8/89/Front_view_of_Statue_of_Liberty_%28cropped%29.jpg', 'AskALotl', 'CC0'),
  L('sf-ggb', 'Golden Gate Bridge', 'San Francisco, USA', 'landmark', [-122.4783, 37.8199, 80], [-122.465, 37.805, 260, -40, -8],
    'Golden Gate Bridge', 'b/bf/Golden_Gate_Bridge_as_seen_from_Battery_East.jpg', 'Frank Schulenburg', 'CC BY-SA 4.0'),
  L('sf-downtown', 'Downtown San Francisco', 'California, USA', 'skyline', [-122.4028, 37.7952, 94], [-122.3943, 37.8069, 294, -150, -8],
    'Transamerica Pyramid', 'c/ce/Transamerica_Pyramid_from_Coit_Tower.jpg', 'Supercarwaar', 'CC BY-SA 4.0'),
  L('chicago', 'Chicago Loop', 'Illinois, USA', 'skyline', [-87.6359, 41.8789, 250], [-87.605, 41.87, 450, -70, -12],
    'Chicago Loop', '8/8a/Chicago_Loop.png', 'Euphoria42', 'CC BY-SA 4.0'),
  L('vegas', 'Las Vegas Strip', 'Nevada, USA', 'skyline', [-115.1728, 36.1126, 640], [-115.15, 36.095, 950, -45, -12],
    'Las Vegas Strip', 'e/ee/Las_Vegas_Strip_09_2017_4897.jpg', 'Mariordo (Mario Roberto Durán Ortiz)', 'CC BY-SA 4.0'),
  L('hollywood', 'Downtown Los Angeles', 'California, USA', 'skyline', [-118.2537, 34.051, 200], [-118.23, 34.035, 420, -50, -10],
    'Downtown Los Angeles', 'e/e4/Skyline_of_Los_Angeles%2C_Downtown_Los_Angeles%2C_California_13.jpg', 'Levi Clancy', 'CC BY-SA 4.0'),
  L('miami', 'Miami & Brickell', 'Florida, USA', 'skyline', [-80.193, 25.758, 54], [-80.174, 25.7481, 294, -60, -6],
    'Brickell', 'd/d2/Miami_Sunset_%2845863661094%29.jpg', 'Joe deSousa', 'CC0'),
  L('seattle', 'Space Needle', 'Seattle, USA', 'skyline', [-122.3491, 47.6204, 124], [-122.3564, 47.629, 274, 150, -8],
    'Space Needle', '2/23/Space_Needle_2011-07-04.jpg', 'Jordon Kalilich', 'Public domain'),
  L('boston', 'Boston Back Bay', 'Massachusetts, USA', 'skyline', [-71.0804, 42.3513, 38], [-71.0907, 42.3645, 278, 150, -8],
    'Back Bay, Boston', 'c/ca/Boston_skyline_from_Longfellow_Bridge_September_2017_panorama_2.jpg', 'King of Hearts', 'CC BY-SA 4.0'),
  L('philly', 'Philadelphia', 'Pennsylvania, USA', 'skyline', [-75.1636, 39.9524, 78], [-75.1548, 39.9407, 278, -30, -8],
    'Philadelphia City Hall', 'b/b3/Philadelphia_city_hall.jpg', 'Toniklemm', 'CC BY-SA 4.0'),
  L('capitol', 'United States Capitol', 'Washington, DC, USA', 'landmark', [-77.0089, 38.8897, 24], [-77.0168, 38.8886, 124, 80, -8],
    'United States Capitol', '9/9f/US_Capitol_east_side.JPG', 'Martin Falbisoner', 'CC BY-SA 3.0'),
  L('arch', 'Gateway Arch', 'St. Louis, USA', 'landmark', [-90.185, 38.6246, 184], [-90.1759, 38.6234, 274, -80, -6],
    'Gateway Arch', '0/00/St_Louis_night_expblend_cropped.jpg', 'Daniel Schwen', 'CC BY-SA 3.0'),
  L('rushmore', 'Mount Rushmore', 'South Dakota, USA', 'landmark', [-103.4591, 43.8791, 1690], [-103.4553, 43.8764, 1740, -45, -7],
    'Mount Rushmore', '8/87/Mount_Rushmore_detail_view_%28100MP%29.jpg', 'Thomas Wolf', 'CC BY-SA 3.0'),
  L('hoover', 'Hoover Dam', 'Nevada, USA', 'landmark', [-114.7377, 36.016, 300], [-114.7423, 36.0116, 490, 40, -17],
    'Hoover Dam', 'c/c8/2017_Aerial_view_Hoover_Dam_4774.jpg', 'Mariordo (Mario Roberto Durán Ortiz)', 'CC BY-SA 4.0'),
  L('toronto', 'Toronto & CN Tower', 'Ontario, Canada', 'skyline', [-79.3871, 43.6426, 225], [-79.3823, 43.6231, 465, -10, -6],
    'CN Tower', '8/8b/Toronto_Skyline_from_Snake_Island%2C_September_11_2026_%2801%29.jpg', 'Dillan Payne', 'CC BY-SA 4.0'),
  L('vancouver', 'Vancouver', 'British Columbia, Canada', 'skyline', [-123.1211, 49.2842, 69], [-123.1273, 49.3072, 429, 170, -8],
    'Downtown Vancouver', 'a/ac/Vancouver_harbour_skyline_%2844723845851%29.jpg', 'dronepicr', 'CC BY 2.0'),
  L('niagara', 'Niagara Falls', 'Ontario, Canada', 'nature', [-79.0756, 43.0773, 69], [-79.0737, 43.0853, 269, -170, -13],
    'Horseshoe Falls', 'b/bb/Aerial_view_of_the_Canadian_Falls_%28Horseshoe_Falls%29_and_the_Hornblower_Niagara_Cruises_boat%3B_Niagara_Falls.JPG', 'Thomaswm', 'CC BY-SA 4.0'),
  L('gcanyon', 'Grand Canyon South Rim', 'Arizona, USA', 'nature', [-112.1129, 36.06, 1500], [-112.13, 36.045, 2350, 20, -12],
    'Grand Canyon', '3/31/Canyon_River_Tree_%28165872763%29.jpeg', 'Lennart Sikkema', 'CC BY 3.0'),
  L('horseshoe', 'Horseshoe Bend', 'Arizona, USA', 'nature', [-111.5168, 36.8795, 985], [-111.5061, 36.8795, 1720, -90, -38],
    'Horseshoe Bend (Arizona)', 'a/a5/Grand_Canyon_Horseshoe_Bend.jpg', 'Thomas Wolf', 'CC BY-SA 3.0'),
  L('yosemite', 'Yosemite Valley', 'California, USA', 'nature', [-119.633, 37.746, 1600], [-119.68, 37.718, 2100, 60, -8],
    'Yosemite Valley', '1/13/Tunnel_View%2C_Yosemite_Valley%2C_Yosemite_NP_-_Diliff.jpg', 'Diliff', 'CC BY-SA 3.0'),
  L('halfdome', 'Half Dome', 'California, USA', 'nature', [-119.5329, 37.746, 2564], [-119.5607, 37.754, 2914, 110, -8],
    'Half Dome', '8/84/Half_Dome_with_Eastern_Yosemite_Valley_%28Zuschnitt%29.jpg', 'Thomas Wolf', 'CC BY-SA 3.0'),
  L('monument', 'Monument Valley', 'Utah, USA', 'nature', [-110.112, 36.998, 1700], [-110.115, 36.975, 1820, 5, -4],
    'Monument Valley', '7/78/Monument_Valley%2C_Utah%2C_USA_%2823611451292%29.jpg', 'Domenico Convertini', 'CC BY-SA 2.0'),
  L('zion', 'Zion Canyon', 'Utah, USA', 'nature', [-112.948, 37.269, 1650], [-112.9408, 37.2812, 2150, -155, -18],
    'Zion Canyon', '1/10/Zion_angels_landing_view.jpg', 'Diliff', 'CC BY-SA 3.0'),
  L('bryce', 'Bryce Canyon', 'Utah, USA', 'nature', [-112.17, 37.6225, 2350], [-112.1555, 37.6245, 2620, -100, -12],
    'Bryce Canyon National Park', 'c/c3/Inspiration_Point_Bryce_Canyon_November_2018_panorama.jpg', 'King of Hearts', 'CC BY-SA 4.0'),
  L('rainier', 'Mount Rainier', 'Washington, USA', 'nature', [-121.7603, 46.8517, 3458], [-121.7603, 46.9505, 4058, 180, -3],
    'Mount Rainier', 'f/f9/Rainier20200906.jpg', 'Caleb Riston', 'CC0'),
  L('craterlake', 'Crater Lake', 'Oregon, USA', 'nature', [-122.1458, 42.9389, 2001], [-122.0927, 42.9164, 2901, -60, -10],
    'Wizard Island', '3/34/Crater_Lake_National_Park%2C_OR_2006_%286539577313%29.jpg', 'inkknife_2000 (7.5 million views +)', 'CC BY-SA 2.0'),
  L('devils', 'Devils Tower', 'Wyoming, USA', 'nature', [-104.7153, 44.5906, 1418], [-104.7083, 44.582, 1658, -30, -12],
    'Devils Tower', '1/1b/Columnar-jointed_porphyritic_phonolite_%28Eocene%2C_49_Ma%3B_Devils_Tower%2C_Wyoming%2C_USA%29_48.jpg', 'James St. John', 'CC BY 4.0'),
  L('diamondhead', 'Diamond Head & Waikiki', 'Honolulu, USA', 'coast', [-157.8056, 21.2619, 86], [-157.7805, 21.2485, 686, -60, -11],
    'Diamond Head, Hawaii', '9/93/Diamond_Head_Hawaii_From_Round_Top_Rd.JPG', 'mar1865', 'CC BY-SA 3.0'),
  L('london', 'Thames & Westminster', 'London, UK', 'landmark', [-0.1246, 51.5007, 70], [-0.11, 51.493, 220, -55, -9],
    'Palace of Westminster', 'd/db/Palace_of_Westminster_as_seen_from_Westminster_Bridge.jpg', 'ThatsTheBoss', 'CC0'),
  L('towerbridge', 'Tower Bridge', 'London, UK', 'landmark', [-0.0753, 51.5056, 74], [-0.0672, 51.5027, 174, -60, -9],
    'Tower Bridge', '5/59/Tower_Bridge_at_Dawn.jpg', 'Fuzzypiggy', 'CC BY-SA 3.0'),
  L('edinburgh', 'Edinburgh Castle', 'Edinburgh, UK', 'historic', [-3.2008, 55.9486, 122], [-3.2119, 55.9497, 242, 100, -10],
    'Edinburgh Castle', '9/97/Edinburgh_Castle_-_aerial_-_2025-04-19_01_%28cropped%29.jpg', '瑞丽江的河水', 'CC BY-SA 4.0'),
  L('paris', 'Eiffel Tower', 'Paris, France', 'landmark', [2.2945, 48.8584, 200], [2.305, 48.852, 260, -50, -8],
    'Eiffel Tower', '8/85/Tour_Eiffel_Wikimedia_Commons_%28cropped%29.jpg', 'Benh LIEU SONG', 'Public domain'),
  L('arc', 'Arc de Triomphe', 'Paris, France', 'landmark', [2.295, 48.8738, 118], [2.3021, 48.8711, 298, -60, -17],
    'Arc de Triomphe', '1/1a/Arc_de_Triomphe_-_Ao%C3%BBt_2026.jpg', 'ZeusUpsistos', 'CC BY-SA 4.0'),
  L('louvre', 'Louvre', 'Paris, France', 'historic', [2.3358, 48.8611, 76], [2.3237, 48.8625, 316, 100, -15],
    'Louvre', '6/66/Louvre_Museum_Wikimedia_Commons.jpg', 'Benh LIEU SONG (Flickr)', 'CC BY-SA 3.0'),
  L('versailles', 'Palace of Versailles', 'Versailles, France', 'historic', [2.1203, 48.8047, 177], [2.1069, 48.8063, 437, 100, -15],
    'Palace of Versailles', 'b/b2/Versailles_Palace_%28FRA%29_%E2%80%93_Equestrian_Olympic_Venue.jpg', 'ToucanWings', 'CC BY-SA 3.0'),
  L('montsaintmichel', 'Mont-Saint-Michel', 'Normandy, France', 'historic', [-1.511, 48.636, 91], [-1.5064, 48.6276, 211, -20, -7],
    'Mont-Saint-Michel', '7/78/Mont-Saint-Michel_vu_du_ciel.jpg', 'Amaustan', 'CC BY-SA 4.0'),
  L('nice', 'Nice Waterfront', 'French Riviera, France', 'coast', [7.2663, 43.6951, 46], [7.252, 43.6864, 306, 50, -10],
    'Promenade des Anglais', '6/60/CollineDuChateau_NiceFrance2022.png', '3602kiva', 'CC0'),
  L('monaco', 'Monaco Harbour', 'Monaco', 'coast', [7.4272, 43.7397, 98], [7.4368, 43.7315, 378, -40, -13],
    'Monte Carlo', 'd/da/Panorama_von_Monaco-La_Turbie.jpg', 'Tobi 87', 'CC BY-SA 3.0'),
  L('rome', 'Colosseum', 'Rome, Italy', 'historic', [12.4922, 41.8902, 70], [12.498, 41.887, 200, -55, -18],
    'Colosseum', 'd/de/Colosseo_2020.jpg', 'FeaturedPics', 'CC BY-SA 4.0'),
  L('vatican', 'St Peter\'s Basilica', 'Vatican City', 'historic', [12.4533, 41.9022, 119], [12.463, 41.9016, 269, -85, -11],
    'St. Peter\'s Basilica', 'f/f5/Basilica_di_San_Pietro_in_Vaticano_September_2015-1a.jpg', 'Alvesgaspar', 'CC BY-SA 4.0'),
  L('florence', 'Florence Cathedral', 'Florence, Italy', 'historic', [11.2569, 43.7731, 133], [11.254, 43.7671, 263, 20, -11],
    'Florence Cathedral', 'c/c7/Cattedrale_di_Santa_Maria_del_Fiore_%E2%80%93_Il_Duomo_di_Firenze.jpg', 'Gary Campbell-Hall', 'CC BY 2.0'),
  L('pisa', 'Leaning Tower of Pisa', 'Pisa, Italy', 'landmark', [10.3964, 43.7231, 66], [10.3919, 43.7212, 156, 60, -12],
    'Leaning Tower of Pisa', '4/4b/Italy_-_Pisa_-_Leaning_Tower.jpg', 'Arne Müseler', 'CC BY-SA 3.0 de'),
  L('milan', 'Milan Cathedral', 'Milan, Italy', 'historic', [9.1914, 45.4642, 194], [9.1847, 45.4615, 344, 60, -14],
    'Milan Cathedral', '7/70/Milan_Cathedral_from_Piazza_del_Duomo.jpg', 'Jiuguang Wang', 'CC BY-SA 3.0'),
  L('venice', 'Venice Grand Canal', 'Venice, Italy', 'historic', [12.3358, 45.438, 40], [12.342, 45.43, 220, -30, -14],
    'Grand Canal (Venice)', '5/51/View_of_the_Grand_Canal_from_Rialto_to_Ca%27Foscari.jpg', 'Didier Descouens', 'CC BY-SA 4.0'),
  L('positano', 'Positano', 'Amalfi Coast, Italy', 'coast', [14.4833, 40.6333, 151], [14.4908, 40.6211, 481, -25, -12],
    'Positano', '9/9b/Positano_Sunset.JPG', 'JeCCo', 'CC BY 4.0'),
  L('manarola', 'Manarola', 'Cinque Terre, Italy', 'coast', [9.7277, 44.1067, 70], [9.7221, 44.1044, 190, 60, -13],
    'Manarola', 'e/e9/Manarola_NW_Cinque_Terre_Sep23_A7C_07233.jpg', 'Timothy A. Gonsalves', 'CC BY-SA 4.0'),
  L('barcelona', 'Sagrada Família', 'Barcelona, Spain', 'landmark', [2.1744, 41.4036, 210], [2.18, 41.399, 300, -45, -12],
    'Sagrada Família', '2/23/Fachada_de_la_Sagrada_Familia_-_2026_-_a.jpg', 'ProtoplasmaKid', 'CC BY 4.0'),
  L('alhambra', 'Alhambra', 'Granada, Spain', 'historic', [-3.5895, 37.1768, 800], [-3.5919, 37.1801, 940, 150, -18],
    'Alhambra', '1/1e/Granada_-_View_from_Mirador_de_San_Nicol%C3%A1s_-_02.jpg', 'Diego Delso', 'CC BY-SA 4.0'),
  L('bilbao', 'Guggenheim Museum', 'Bilbao, Spain', 'landmark', [-2.9339, 43.2686, 72], [-2.9365, 43.2719, 182, 150, -15],
    'Guggenheim Museum Bilbao', 'c/c7/Museo_Guggenheim%2C_Bilbao_%2831273245344%29.jpg', 'Naotake Murayama', 'CC BY 2.0'),
  L('lisbon', '25 de Abril Bridge', 'Lisbon, Portugal', 'coast', [-9.1769, 38.6892, 111], [-9.1683, 38.7077, 371, -160, -7],
    '25 de Abril Bridge', '5/51/25_De_Abril_Bridge_%28226290561%29.jpeg', 'Mike', 'CC BY 3.0'),
  L('porto', 'Dom Luís I Bridge', 'Porto, Portugal', 'historic', [-8.6093, 41.1399, 79], [-8.617, 41.1388, 219, 80, -12],
    'Dom Luís I Bridge', 'e/e8/Puente_Don_Luis_I%2C_Oporto%2C_Portugal%2C_2012-05-09%2C_DD_02.JPG', 'Diego Delso', 'CC BY-SA 3.0'),
  L('berlin', 'Brandenburg Gate', 'Berlin, Germany', 'landmark', [13.3777, 52.5163, 86], [13.369, 52.5154, 216, 80, -12],
    'Brandenburg Gate', 'a/a6/Brandenburger_Tor_abends.jpg', 'Thomas Wolf', 'CC BY-SA 3.0'),
  L('cologne', 'Cologne Cathedral', 'Cologne, Germany', 'historic', [6.9583, 50.9414, 168], [6.9696, 50.9426, 278, -100, -8],
    'Cologne Cathedral', '0/04/K%C3%B6lner_Dom_-_Westfassade_2022_ohne_Ger%C3%BCst-0968_b.jpg', 'Raimond Spekking', 'CC BY-SA 4.0'),
  L('neuschwanstein', 'Neuschwanstein Castle', 'Bavaria, Germany', 'historic', [10.7494, 47.5575, 1030], [10.7504, 47.561, 1130, -170, -14],
    'Neuschwanstein Castle', 'e/ef/Schloss_Neuschwanstein_%2845_mm%29.jpg', 'AuHaidhausen', 'CC BY 4.0'),
  L('frankfurt', 'Frankfurt Skyline', 'Frankfurt, Germany', 'skyline', [8.6703, 50.1122, 248], [8.6822, 50.099, 448, -30, -7],
    'Bankenviertel', '3/39/Frankfurt_am_Main%2C_St._Katharinenkirche_an_der_Hauptwache.jpg', 'Dr. Thomas Liptak', 'CC BY-SA 4.0'),
  L('hamburg', 'Elbphilharmonie', 'Hamburg, Germany', 'coast', [9.9842, 53.5414, 81], [9.9789, 53.5359, 211, 30, -11],
    'Elbphilharmonie', 'c/c2/Elbphilharmonie_2025.jpg', 'Evgenii Salganik', 'CC BY 4.0'),
  L('matterhorn', 'Matterhorn', 'Zermatt, Switzerland', 'nature', [7.6586, 45.9763, 4478], [7.72, 45.99, 3900, -110, 3],
    'Matterhorn', '6/60/Matterhorn_from_Domh%C3%BCtte_-_2.jpg', 'chil', 'CC BY-SA 3.0'),
  L('lauterbrunnen', 'Lauterbrunnen Valley', 'Bern, Switzerland', 'nature', [7.9074, 46.595, 847], [7.9074, 46.6094, 1197, 180, -12],
    'Lauterbrunnen', '2/29/1_lauterbrunnen_valley_wengen_2022.jpg', 'Chensiyuan', 'CC BY-SA 4.0'),
  L('amsterdam', 'Amsterdam Canals', 'Amsterdam, Netherlands', 'historic', [4.8878, 52.365, 45], [4.8793, 52.3588, 265, 40, -14],
    'Canals of Amsterdam', '5/57/Imagen_de_los_canales_conc%C3%A9ntricos_en_%C3%81msterdam.png', 'Andrés Barrios', 'CC BY-SA 4.0'),
  L('atomium', 'Atomium', 'Brussels, Belgium', 'landmark', [4.3411, 50.8947, 142], [4.3443, 50.8912, 212, -30, -9],
    'Atomium', '6/67/The_Atomium_during_civil_twilight_%28DSCF1135%29.jpg', 'Trougnouf (Benoit Brummer)', 'CC BY 4.0'),
  L('prague', 'Prague Castle', 'Prague, Czechia', 'historic', [14.4, 50.09, 286], [14.408, 50.0857, 456, -50, -13],
    'Prague Castle', '5/5e/Karl%C5%AFv_most_Praha%2C_Star%C3%A9_M%C4%9Bsto_20170810_007.jpg', 'Tilman2007', 'CC BY-SA 4.0'),
  L('budapest', 'Hungarian Parliament', 'Budapest, Hungary', 'historic', [19.0456, 47.5069, 175], [19.0351, 47.5057, 315, 80, -10],
    'Hungarian Parliament Building', '9/99/Hungarian_Parliament_Building_from_across_the_Danube%2C_2025-01-11.jpg', 'Kilyann Le Hen', 'CC BY 4.0'),
  L('vienna', 'Schönbrunn Palace', 'Vienna, Austria', 'historic', [16.3119, 48.1845, 234], [16.3156, 48.1913, 434, -160, -14],
    'Schönbrunn Palace', 'c/c9/Wien_-_Schloss_Sch%C3%B6nbrunn.JPG', 'C.Stadler/Bwag', 'CC BY-SA 4.0'),
  L('athens', 'Acropolis', 'Athens, Greece', 'historic', [23.7261, 37.9717, 170], [23.7209, 37.9675, 310, 45, -12],
    'Acropolis of Athens', '2/2c/1029_Acropolis_of_Athens_in_Greece_at_night_Photo_by_Giles_Laurent.jpg', 'Giles Laurent', 'CC BY-SA 4.0'),
  L('santorini', 'Oia', 'Santorini, Greece', 'coast', [25.3755, 36.4618, 120], [25.3724, 36.455, 220, 20, -7],
    'Oia, Greece', '3/37/Oia_sunset_-_panoramio_%282%29.jpg', 'TomasEE', 'CC BY 3.0'),
  L('dubrovnik', 'Dubrovnik Old Town', 'Dubrovnik, Croatia', 'historic', [18.1083, 42.6403, 50], [18.1154, 42.6341, 270, -40, -14],
    'Dubrovnik', '6/67/The_walls_of_the_fortress_and_View_of_the_old_city._panorama.jpg', 'Zysko serhii', 'CC BY-SA 4.0'),
  L('copenhagen', 'Nyhavn', 'Copenhagen, Denmark', 'historic', [12.5906, 55.6797, 37], [12.5988, 55.677, 197, -60, -15],
    'Nyhavn', 'a/ad/The_Nyhavn_Canal_3.jpg', 'European Commission', 'CC BY 4.0'),
  L('stockholm', 'Gamla Stan', 'Stockholm, Sweden', 'historic', [18.0708, 59.325, 43], [18.0648, 59.3166, 263, 20, -12],
    'Gamla Stan', '8/8a/Gamla_stan_September_2014_01.jpg', 'Arild Vågen', 'CC BY-SA 4.0'),
  L('iceland', 'Hallgrímskirkja', 'Reykjavík, Iceland', 'landmark', [-21.9266, 64.1417, 120], [-21.915, 64.146, 220, -120, -14],
    'Hallgrímskirkja', '8/8b/Hallgrimskirkja_mai_2026.jpg', 'Steinninn', 'CC BY 4.0'),
  L('tokyo', 'Shinjuku Skyline', 'Tokyo, Japan', 'skyline', [139.6917, 35.6895, 280], [139.71, 35.68, 420, -60, -8],
    'Shinjuku', 'b/b2/Skyscrapers_of_Shinjuku_2009_January.jpg', 'Morio', 'CC BY-SA 3.0'),
  L('tokyotower', 'Tokyo Tower', 'Tokyo, Japan', 'landmark', [139.7456, 35.6586, 178], [139.7414, 35.6493, 308, 20, -7],
    'Tokyo Tower', '5/58/Tokyo_Tower_2023.jpg', 'Akonnchiroll', 'CC BY-SA 4.0'),
  L('shibuya', 'Shibuya Crossing', 'Tokyo, Japan', 'skyline', [139.7005, 35.6595, 60], [139.6983, 35.6605, 330, 120, -50],
    'Shibuya Crossing', '8/88/Shibuya_Crossing%2C_Aerial.jpg', 'David Kernan', 'CC BY 4.0'),
  L('osaka', 'Osaka Castle', 'Osaka, Japan', 'historic', [135.5258, 34.6872, 82], [135.5315, 34.6889, 182, -110, -10],
    'Osaka Castle', 'c/ca/Osaka_Castle_03bs3200.jpg', '663highland', 'CC BY 2.5'),
  L('fuji', 'Mount Fuji', 'Shizuoka, Japan', 'nature', [138.7274, 35.3606, 3776], [138.634, 35.5, 2500, 150, -4],
    'Mount Fuji', 'f/f8/View_of_Mount_Fuji_from_%C5%8Cwakudani_20211202.jpg', 'Suicasmo', 'CC BY-SA 4.0'),
  L('hongkong', 'Victoria Harbour', 'Hong Kong', 'skyline', [114.1694, 22.285, 150], [114.175, 22.299, 280, 190, -8],
    'Victoria Harbour', '0/0e/Hong_Kong_Island_Skyline_2009.jpg', 'WiNG', 'CC BY-SA 3.0'),
  L('singapore', 'Marina Bay', 'Singapore', 'skyline', [103.8607, 1.2834, 220], [103.87, 1.278, 260, -55, -6],
    'Marina Bay Sands', 'c/c7/Marina_Bay_Sands_%28I%29.jpg', 'Supanut Arunoprayote', 'CC BY 4.0'),
  L('sydney', 'Sydney Opera House', 'Sydney, Australia', 'coast', [151.2153, -33.8568, 40], [151.225, -33.85, 220, -125, -10],
    'Sydney Opera House', '3/38/Sydney_opera_house_side_view.jpg', 'Mfield', 'CC BY-SA 3.0'),
  L('melbourne', 'Melbourne', 'Victoria, Australia', 'skyline', [144.963, -37.814, 118], [144.9587, -37.8335, 398, 10, -7],
    'Melbourne central business district', 'f/fc/Rotor_One_Helicopter_Flying_over_Melbourne_City_CBD.jpg', 'Edtau', 'CC BY-SA 4.0'),
  L('rio', 'Christ the Redeemer', 'Rio de Janeiro, Brazil', 'landmark', [-43.2105, -22.9519, 720], [-43.2, -22.945, 760, -125, -4],
    'Christ the Redeemer (statue)', '4/4f/Christ_the_Redeemer_-_Cristo_Redentor.jpg', 'Arne Müseler', 'CC BY-SA 3.0 de'),
  L('sugarloaf', 'Sugarloaf Mountain', 'Rio de Janeiro, Brazil', 'coast', [-43.1567, -22.9494, 275], [-43.1411, -22.9442, 625, -110, -12],
    'Sugarloaf Mountain', '8/8d/P%C3%A3o_de_A%C3%A7ucar_-_Sugarloaf_Mountain_-_Zuckerhut_-_2022.jpg', 'Arne Müseler', 'CC BY-SA 3.0 de'),
  L('capetown', 'Table Mountain', 'Cape Town, South Africa', 'nature', [18.4039, -33.9628, 1080], [18.43, -33.91, 750, -150, -2],
    'Table Mountain', 'd/dc/Table_Mountain_DanieVDM.jpg', 'Danie van der Merwe', 'CC BY 2.0'),
]
