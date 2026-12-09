import type { LucideIcon } from 'lucide-react'
import {
  Aperture, ArrowLeftRight, ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, ArrowUpToLine, Binoculars, Camera, CassetteTape,
  Clapperboard, Cloud, CloudFog, CloudLightning, CloudRain, Drone, Expand, Film, Focus, Grid3x3, Helicopter, Locate, Moon, Mountain, MoveHorizontal,
  Plane, Projector, RadioTower, RotateCw, Route, Snowflake, Spline, Sun, SunDim, Sunrise, Sunset, Telescope, TrendingDown,
  TrendingUp, Tv, Wind, Zap,
} from 'lucide-react'

/** Line icon for each quick preset, in the same Lucide set as the toolbars. */
export const PRESET_ICONS: Record<string, LucideIcon> = {
  // Establish
  orbitSlow: Spline, orbit360: RotateCw, vertigoTele: Telescope, opHover: MoveHorizontal, pedestal: ArrowUp,
  // Approach & Reveal
  pushIn: ArrowRight, pullBack: Expand, dronie: ArrowUpLeft, riseOverRidge: Mountain, tiltUpReveal: ArrowUpToLine, craneTilt: ArrowUpRight, dollyZoom: Focus,
  // Pass & Track
  truck: ArrowLeftRight, opTrack: Route, flyover: Plane, opPullUp: TrendingUp,
  // Top-Down
  topDownRise: Locate, topDownTrack: Grid3x3,
  // Heli & FPV
  opHeli: Helicopter, heliApproach: Helicopter, fpvDive: TrendingDown,
  // Time & weather
  goldenHour: SunDim, blueHour: Moon, harshNoon: Sun, sunsetLapse: Sunset, sunriseLapse: Sunrise, stormRoll: CloudLightning, overcast: Cloud,
  morningFog: CloudFog, snowfall: Snowflake, rainy: CloudRain, cirrus: Wind,
  // Look
  lookFilmNews: Film, lookTape: CassetteTape, lookEng: RadioTower, lookSdHeli: Tv, lookBlockbuster: Clapperboard, lookDoc: Drone, lookVintage: Projector,
  lookNatGeo: Binoculars, lookFPV: Zap, lookAmber: Aperture,
}

export const presetIcon = (id: string): LucideIcon => PRESET_ICONS[id] ?? Camera
