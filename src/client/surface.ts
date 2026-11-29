import { useEffect, useState } from 'react'

export interface SurfaceColors {
  background: string
  color: string
}

const LIGHT: SurfaceColors = { background: '#ffffff', color: '#111827' }
const DARK: SurfaceColors = { background: '#26262b', color: '#f3f4f6' }

/** True when the host text color is light, i.e. the host renders a dark theme. */
function hostIsDark(): boolean {
  if (typeof document === 'undefined') return false
  const el = document.body ?? document.documentElement
  const m = getComputedStyle(el).color.match(/\d+(\.\d+)?/g)
  if (!m || m.length < 3) return false
  const [r, g, b] = m.slice(0, 3).map(Number) as [number, number, number]
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5
}

/** Opaque surface colors matching the host theme (the host does not define --dsw-alias-bg-elevated). */
export function useSurfaceColors(): SurfaceColors {
  const [dark, setDark] = useState(hostIsDark)
  useEffect(() => {
    const update = () => setDark(hostIsDark())
    update()
    const obs = new MutationObserver(update)
    obs.observe(document.documentElement, { attributes: true })
    if (document.body) obs.observe(document.body, { attributes: true })
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', update)
    return () => {
      obs.disconnect()
      mq?.removeEventListener?.('change', update)
    }
  }, [])
  return dark ? DARK : LIGHT
}
