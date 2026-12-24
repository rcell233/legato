import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'

export type SelectOption = { value: string; label: ReactNode; hint?: ReactNode }

/** Shared theme and keyboard interaction for compact filters and form fields.
 * Portals let the menu escape scrollable practice and mixer panels. */
export function Select({
  value,
  options,
  onChange,
  label,
  icon,
  title,
  ariaLabel,
  disabled = false,
  variant = 'filter',
  className = '',
  align = 'start',
  menuMinWidth = 150,
}: {
  value: string
  options: readonly SelectOption[]
  onChange: (v: string) => void
  /** 触发器内的小标题，如「调性」 */
  label?: ReactNode
  icon?: ReactNode
  title?: string
  ariaLabel?: string
  disabled?: boolean
  variant?: 'filter' | 'field'
  className?: string
  align?: 'start' | 'end'
  menuMinWidth?: number
}) {
  const id = useId()
  const name = ariaLabel ?? (typeof label === 'string' ? label : title)
  const [expanded, setOpen] = useState(false)
  const unavailable = disabled || !options.length
  const open = expanded && !unavailable
  const [highlight, setActive] = useState(0)
  const active = Math.min(highlight, options.length - 1)
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxH: number } | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const idx = Math.max(0, options.findIndex((o) => o.value === value))
  const cur = options[idx]

  const place = useCallback(() => {
    const r = btn.current?.getBoundingClientRect()
    if (!r) return
    const viewportWidth = document.documentElement.clientWidth
    const viewportHeight = window.innerHeight
    const below = viewportHeight - r.bottom - 14
    const above = r.top - 14
    const touch = window.matchMedia('(pointer: coarse)').matches
    const menuHeight = touch ? 390 : 332
    const up = below < Math.min(menuHeight, options.length * (touch ? 42 : 32) + 12) && above > below
    const width = Math.min(Math.max(r.width, menuMinWidth), viewportWidth - 16)
    const anchor = align === 'end' ? r.right - width : r.left
    const left = Math.max(8, Math.min(anchor, viewportWidth - width - 8))
    setPos({
      top: up ? undefined : r.bottom + 6,
      bottom: up ? viewportHeight - r.top + 6 : undefined,
      left,
      width,
      maxH: Math.min(menuHeight, Math.max(0, up ? above : below)),
    })
  }, [align, menuMinWidth, options.length])

  useLayoutEffect(() => {
    if (unavailable) setOpen(false)
    if (!open || !btn.current) return
    place()
    const resize = new ResizeObserver(place)
    resize.observe(btn.current)
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setOpen(false)
    })
    visibility.observe(btn.current)
    return () => {
      resize.disconnect()
      visibility.disconnect()
    }
  }, [open, place, unavailable])

  useLayoutEffect(() => {
    // Keep the active option visible without scrolling the page or the parent mixer.
    const list = menu.current
    const item = list?.children[active] as HTMLElement | undefined
    if (!open || !list || !item) return
    const top = item.offsetTop - 5
    const bottom = item.offsetTop + item.offsetHeight + 5
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
  }, [open, pos, active])

  useEffect(() => {
    if (!open) return
    const down = (e: Event) => {
      const t = e.target as Node
      if (!btn.current?.contains(t) && !menu.current?.contains(t)) setOpen(false)
    }
    const scroll = (e: Event) => {
      if (!(e.target instanceof Node && menu.current?.contains(e.target))) place()
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('focusin', down, true)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', scroll, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('focusin', down, true)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [open, place])

  const pick = (i: number) => {
    const o = options[i]
    if (!o || unavailable) return
    setOpen(false)
    btn.current?.focus({ preventScroll: true })
    if (o.value !== value) onChange(o.value)
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (unavailable) return
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        setActive(idx)
        setOpen(true)
      }
      return
    }
    if (e.key === 'Tab') {
      setOpen(false)
      return
    }
    // Do not route a menu key to playback shortcuts or the test keyboard.
    e.stopPropagation()
    switch (e.key) {
      case 'ArrowDown': setActive((active + 1) % options.length); break
      case 'ArrowUp': setActive((active - 1 + options.length) % options.length); break
      case 'Home': setActive(0); break
      case 'End': setActive(options.length - 1); break
      case 'Enter':
      case ' ': pick(active); break
      case 'Escape': setOpen(false); break
      default: return
    }
    e.preventDefault()
  }

  return (
    <>
      <button
        ref={btn}
        type="button"
        role="combobox"
        className={`dd-trigger ${variant === 'field' ? 'dd-field' : idx > 0 ? 'changed' : ''} ${open ? 'open' : ''} ${className}`}
        title={title ?? (typeof cur?.label === 'string' ? cur.label : undefined)}
        disabled={unavailable}
        aria-label={name}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        onClick={() => {
          setActive(idx)
          setOpen((o) => !o)
        }}
        onKeyDown={onKey}
      >
        {icon}
        {label && <span className="dd-label">{label}</span>}
        <span className="dd-value">{cur?.label}</span>
        {variant === 'field' && cur?.hint != null && <span className="dd-opt-hint num">{cur.hint}</span>}
        <ChevronDown size={13} className="dd-chev" />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menu}
            id={id}
            role="listbox"
            aria-label={name}
            className="dd-menu"
            style={{ top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, maxHeight: pos.maxH }}
            // Keep focus on the trigger and the owning practice popover open.
            onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}
          >
            {options.map((o, i) => (
              <div
                key={o.value}
                id={`${id}-${i}`}
                role="option"
                aria-selected={i === idx}
                className={`dd-opt ${i === idx ? 'sel' : ''} ${i === active ? 'act' : ''}`}
                onPointerMove={e => { if (e.pointerType === 'mouse' && active !== i) setActive(i) }}
                onClick={() => pick(i)}
              >
                <span className="dd-opt-label">{o.label}</span>
                {o.hint != null && <span className="dd-opt-hint num">{o.hint}</span>}
                <Check size={13} className="dd-opt-check" />
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  )
}
