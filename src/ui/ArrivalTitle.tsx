// The name of a place over the picture on arrival, while its map comes in.
// Part of the interface only: renders never show it.
import { useEffect, useState, type FC } from 'react'
import { useStore } from '../state/store'
import { arrival, type Arrival } from './goTo'

export const ArrivalTitle: FC = () => {
  const [now, setNow] = useState<Arrival | null>(null)
  const off = useStore(s => s.ui.playing || s.ui.exporting)
  useEffect(() => {
    let t = 0
    const on = (): void => { setNow(arrival.now); clearTimeout(t); t = window.setTimeout(() => setNow(null), 5200) }
    arrival.listen.add(on)
    return () => { arrival.listen.delete(on); clearTimeout(t) }
  }, [])
  if (now == null || off) return null
  return <div className="arrival" key={now.at} aria-hidden="true"><b>{now.name}</b>{now.region !== '' && <span>{now.region}</span>}</div>
}
