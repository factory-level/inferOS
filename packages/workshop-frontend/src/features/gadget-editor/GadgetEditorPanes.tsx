import type { ReactNode } from 'react'

type Props = {
  chat: ReactNode
  divider: ReactNode
  children: ReactNode
  chatWidth: string
  expanded: boolean
  mobileChat: boolean
  railWidth?: number
  transition?: string
}

/** Both panes stay mounted so switching to chat on a phone preserves the running preview. */
export const GadgetEditorPanes = ({
  chat, divider, children, chatWidth, expanded, mobileChat, railWidth = 0, transition = '',
}: Props) => (
  <>
    <div
      className={`flex flex-col flex-shrink-0 max-md:!w-full ${mobileChat ? '' : 'max-md:hidden'} ${transition} ${expanded ? 'border-r border-kumo-line' : ''}`}
      style={{ width: expanded ? chatWidth : `calc(100% - ${railWidth}px)` }}
    >
      {chat}
    </div>
    {divider}
    <div
      className={`flex flex-shrink-0 min-w-0 overflow-hidden bg-kumo-base max-md:!w-full max-md:!opacity-100 ${mobileChat ? 'max-md:hidden' : ''} ${transition}`}
      style={{ width: expanded ? `calc(100% - ${chatWidth} - 1px)` : 0, opacity: expanded ? 1 : 0 }}
    >
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
        {children}
      </div>
    </div>
  </>
)
