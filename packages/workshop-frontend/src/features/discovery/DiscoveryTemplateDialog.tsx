import { Button, Dialog } from '@cloudflare/kumo'
import type { ShellTemplate } from './shellSearch'

export const DiscoveryTemplateDialog = ({ template, onClose }: {
  template: ShellTemplate
  onClose: () => void
}) => <Dialog.Root open onOpenChange={open => { if (!open) onClose() }}>
  <Dialog className="p-6">
    <Dialog.Title>{template.title}</Dialog.Title>
    <Dialog.Description className="mt-2 text-kumo-subtle">{template.purpose}</Dialog.Description>
    <p className="mt-4 text-sm text-kumo-subtle">
      Widget template{template.version === null ? '' : ` · version ${template.version}`}
    </p>
    <p className="my-4 text-sm text-kumo-default">
      This template has no selected record. Open a record in its application to use it.
    </p>
    <Button onClick={onClose}>Close</Button>
  </Dialog>
</Dialog.Root>
