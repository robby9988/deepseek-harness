import { BrandWordmark, MisiLogo } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the official Misi mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the official Misi brain-leaf-maze mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <MisiLogo size={size} />
}

/**
 * Render the official Misi name artwork without its independently slotted mark.
 * @returns the official Misi wordmark.
 */
export function OfficialBrandName() {
  return <BrandWordmark includeMark={false} />
}
