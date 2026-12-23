import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'

export type SelectOption = { value: string; label: ReactNode; hint?: ReactNode }

/**
 * 主题化下拉选择：替代原生 <select>（原生弹出层是系统白底样式，和深色主题冲突）。
 * 菜单渲染到 body，自动向上/向下展开；支持 ↑↓ Enter Esc。
 */
export function Select({
  value,
  options,
  onChange,
  label,
  icon,
  title,
  align = 'start',
  menuMinWidth = 150,
}: {
  value: string
  options: SelectOption[]
  onChange: (v: string) => void
  /** 触发器内的小标题，如「状态」 */
  label?: ReactNode
  icon?: ReactNode
  title?: string
  align?: 'start' | 'end'
  menuMinWidth?: number
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxH: number } | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const idx = Math.max(0, options.findIndex((o) => o.value === value))
  const cur = options[idx]

  const place = useCallback(() => {
    const r = btn.current?.getBoundingClientRect()
    if (!r) return
    const below = window.innerHeight - r.bottom - 12
    const up = below < 220 && r.top > below
    const width = Math.max(r.width, menuMinWidth)
    let left = align === 'end' ? r.right - width : r.left
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8))
    setPos({
      top: up ? undefined : r.bottom + 6,
      bottom: up ? window.innerHeight - r.top + 6 : undefined,
      left,
      width,
      maxH: Math.min(340, Math.max(140, up ? r.top - 12 : below)),
    })
  }, [align, menuMinWidth])

  useLayoutEffect(() => {
    if (open) place()
  }, [open, place])

  useLayoutEffect(() => {
    if (open && pos) menu.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [open, pos, active])

  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      const t = e.target as Node
      if (!btn.current?.contains(t) && !menu.current?.contains(t)) setOpen(false)
    }
    const scroll = (e: Event) => {
      if (!(e.target instanceof Node && menu.current?.contains(e.target))) place()
    }
    document.addEventListener('pointerdown', down, true)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', scroll, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [open, place])

  const pick = (i: number) => {
    const o = options[i]
    if (o && o.value !== value) onChange(o.value)
    setOpen(false)
    btn.current?.focus()
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        setActive(idx)
        setOpen(true)
      }
      return
    }
    if (e.key !== 'Tab') e.stopPropagation()
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => (a + 1) % options.length) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (a - 1 + options.length) % options.length) }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(active) }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false) }
    else if (e.key === 'Tab') setOpen(false)
  }

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`dd-trigger ${open ? 'open' : ''} ${idx > 0 ? 'changed' : ''}`}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setActive(idx)
          setOpen((o) => !o)
        }}
        onKeyDown={onKey}
      >
        {icon}
        {label && <span className="dd-label">{label}</span>}
        <span className="dd-value">{cur?.label}</span>
        <ChevronDown size={13} className="dd-chev" />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menu}
            role="listbox"
            className="dd-menu"
            style={{ top: pos.top, bottom: pos.bottom, left: pos.left, minWidth: pos.width, maxHeight: pos.maxH }}
          >
            {options.map((o, i) => (
              <div
                key={o.value}
                role="option"
                aria-selected={i === idx}
                className={`dd-opt ${i === idx ? 'sel' : ''} ${i === active ? 'act' : ''}`}
                onPointerEnter={() => setActive(i)}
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
