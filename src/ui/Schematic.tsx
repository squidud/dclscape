import type { FC } from 'react'

/** the areas of the workspace, in the walkthrough's drawing of it */
export type Area = 'top' | 'left' | 'view' | 'right' | 'time'

export const Schematic: FC<{ areas: Area[]; labels: Partial<Record<Area, string>> }> = ({ areas, labels }) => (
  <div className="tour-schematic">
    {(['top', 'left', 'view', 'right', 'time'] as const).map(a => (
      <div key={a} className={`ts-${a}${areas.includes(a) ? ' lit' : ''}`}>
        {a === 'view' && <div className="ts-horizon" />}
        {a === 'time' && <div className="ts-keys"><i /><i /><i /></div>}
        {areas.includes(a) && labels[a] != null && <span>{labels[a]}</span>}
      </div>
    ))}
  </div>
)
