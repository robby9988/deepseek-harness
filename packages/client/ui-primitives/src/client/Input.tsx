// Input: single-line text input atom (search boxes, inline forms). Multi-line
// inline edits use InlineEditor; the composer is owned by the conversation package.

import { forwardRef, useRef, type InputHTMLAttributes, type ReactNode } from 'react'
import clsx from 'clsx'
import css from './Input.module.css'
import { useFocusFlowBorder } from './useFocusFlowBorder.ts'

/**
 * Render a text input with an optional leading icon.
 * @param props.icon - optional 16px leading icon node.
 * @param ref - the native input, cleared when it unmounts.
 * @returns wrapper span containing the native input; input attributes pass through.
 */
export const Input = forwardRef<HTMLInputElement, {
  icon?: ReactNode
  className?: string
} & InputHTMLAttributes<HTMLInputElement>>(function Input({ icon, className, ...rest }, ref) {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  useFocusFlowBorder(wrapRef, !rest.disabled)
  return (
    <span ref={wrapRef} className={clsx(css.wrap, className)}>
      {icon != null && <span className={css.icon}>{icon}</span>}
      <input ref={ref} className={css.input} {...rest} />
    </span>
  )
})
