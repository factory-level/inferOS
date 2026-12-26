import type { ReactNode } from 'react'

export const TOPBAR_H = 56

/** The Workshop header shared by the code editor and the declarative editor. */
export const GadgetEditorBar = ({ children }: { children: ReactNode }) => (
  <div
    className="relative flex shrink-0 items-center justify-between gap-1 border-b border-kumo-line bg-kumo-base/80 px-2 backdrop-blur-md sm:gap-3 sm:px-6"
    style={{ height: TOPBAR_H }}
  >
    {children}
  </div>
)
