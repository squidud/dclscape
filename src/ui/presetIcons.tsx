import type { LucideIcon } from 'lucide-react'
import {
  Aperture, ArrowDownToLine, ArrowLeftRight, ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, ArrowUpToLine, Binoculars, Camera, CassetteTape,
  Clapperboard, Cloud, CloudFog, CloudLightning, CloudRain, Drone, Expand, Film, Focus, Grid3x3, Helicopter, Locate, Moon, Mountain, MoveHorizontal,
  MoveUpRight, Orbit, Plane, Projector, RadioTower, RotateCw, Route, Snowflake, Spline, Sun, SunDim, Sunrise, Sunset, Telescope, ToyBrick, TrendingDown,
  TrendingUp, Tv, Wind, Zap,
} from 'lucide-react'

/** Line icon for each quick preset, in the same Lucide set as the toolbars. */
export const PRESET_ICONS: Record<string, LucideIcon> = {
  // Pilot
  opOrbit: Orbit, opReveal: MoveUpRight, opTrack: Route, opHeli: Helicopter, opFpvDive: TrendingDown, opPullUp: TrendingUp, opHover: MoveHorizontal,
  // Motion
  orbit360: RotateCw, orbitSlow: Spline, pushIn: ArrowRight, truck: ArrowLeftRight, pedestal: ArrowUp, craneTilt: ArrowUpRight, dollyZoom: Focus,
  // Reveal
  pullBack: Expand, dronie: ArrowUpLeft, tiltUpReveal: ArrowUpToLine, riseOverRidge: Mountain,
  // Aerial classic
  topDownRise: Locate, topDownTrack: Grid3x3, flyover: Plane, heliApproach: Helicopter, fpvDive: ArrowDownToLine, vertigoTele: Telescope,
  // Time & weather
  goldenHour: SunDim, blueHour: Moon, harshNoon: Sun, sunsetLapse: Sunset, sunriseLapse: Sunrise, stormRoll: CloudLightning, overcast: Cloud,
  morningFog: CloudFog, snowfall: Snowflake, rainy: CloudRain, cirrus: Wind,
  // Look
  lookFilmNews: Film, lookTape: CassetteTape, lookEng: RadioTower, lookSdHeli: Tv, lookBlockbuster: Clapperboard, lookDoc: Drone, lookVintage: Projector,
  lookNatGeo: Binoculars, lookFPV: Zap, lookToy: ToyBrick, lookBudget: Camera, lookAmber: Aperture,
}

export const presetIcon = (id: string): LucideIcon => PRESET_ICONS[id] ?? Camera
