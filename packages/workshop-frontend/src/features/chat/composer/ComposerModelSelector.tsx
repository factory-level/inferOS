import { DropdownMenu } from "@cloudflare/kumo";
import { CaretDown } from "@phosphor-icons/react";
import { useCallback, useState } from "react";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";

/**
 * The composer's model, or null for "No agent". `name` labels it when `models` doesn't offer it,
 * such as a hidden model an existing chat last ran on; the raw id is shown when that is absent too.
 */
export type SelectedModel = { id: string; name?: string } | null;

type ComposerModelSelectorProps = {
  models: readonly AiChatAuthorInfo[];
  selectedModel: SelectedModel;
  /**
   * True until the user's models and preferred model are known. With no model selected, a
   * placeholder then stands in for the selector, since "No agent" would read as a choice.
   */
  loading?: boolean;
  onModelChange: (modelId: string | null) => void;
};

export const ComposerModelSelector = ({
  models,
  selectedModel,
  loading = false,
  onModelChange,
}: ComposerModelSelectorProps) => {
  const [menuHost, setMenuHost] = useState<HTMLElement | null>(null);
  const setTrigger = useCallback((button: HTMLButtonElement | null) => {
    setMenuHost(button?.closest<HTMLElement>('dialog, [role="dialog"], main') ?? null);
  }, []);

  if (loading && selectedModel == null) {
    return (
      <span
        role="status"
        aria-label="Loading models"
        className="inline-flex h-10 items-center gap-1.5 px-2 sm:h-8"
      >
        {/* The trigger's own box and caret, so only the label changes when the models arrive.
            The bar stays hidden for the first 200ms, which a load on a healthy connection beats. */}
        <span className="h-2 w-16 animate-pulse rounded-full bg-kumo-tint opacity-0 [animation-delay:200ms]" />
        <CaretDown size={12} weight="bold" className="flex-shrink-0 text-kumo-inactive opacity-50" />
      </span>
    );
  }

  const selectedModelLabel = selectedModel == null
    ? "No agent"
    : models.find((model) => model.id === selectedModel.id)?.name ??
      selectedModel.name ?? selectedModel.id;

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button
            type="button"
            ref={setTrigger}
            className="group inline-flex min-h-10 min-w-0 max-w-40 cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[14px] leading-4 text-kumo-subtle transition-[background-color,color,transform] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default focus-visible:bg-kumo-tint focus-visible:text-kumo-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-default active:scale-[0.97] data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default sm:min-h-8 sm:max-w-64 sm:text-sm"
            aria-label="Select model"
            aria-description={selectedModelLabel}
            title={selectedModelLabel}
          >
            <span className="line-clamp-3 min-w-0 text-left whitespace-normal [overflow-wrap:anywhere]">{selectedModelLabel}</span>
            <CaretDown
              size={12}
              weight="bold"
              className="flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out group-data-[popup-open]:rotate-180"
            />
          </button>
        }
      />
      <DropdownMenu.Content
        container={menuHost}
        align="end"
        className="themed-floating-shadow-lg !z-[1100] !min-w-[min(190px,100dvw-2rem)] !max-w-[min(24rem,100dvw-2rem)] overflow-y-auto rounded-2xl border border-kumo-line/70 bg-kumo-base p-1">
        <DropdownMenu.RadioGroup
          value={selectedModel?.id ?? null}
          onValueChange={(id: string | null) => onModelChange(id)}
        >
          {models.map((model) => (
            <DropdownMenu.RadioItem
              key={model.id}
              value={model.id}
              closeOnClick
              className="!h-auto min-h-11 gap-3 rounded-xl !px-3 !py-2 text-sm font-medium text-kumo-default data-highlighted:bg-kumo-tint"
            >
              <span className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere]">
                <span className="block">{model.name}</span>
                {model.description && (
                  <span className="block text-xs font-normal text-kumo-subtle">
                    {model.description}
                  </span>
                )}
              </span>
              <DropdownMenu.RadioItemIndicator className="shrink-0 text-kumo-default" />
            </DropdownMenu.RadioItem>
          ))}
          <div className="my-1 border-t border-kumo-line/70" />
          <DropdownMenu.RadioItem
            value={null}
            closeOnClick
            className="!h-auto min-h-11 gap-3 rounded-xl !px-3 !py-2 text-sm font-medium text-kumo-default data-highlighted:bg-kumo-tint"
          >
            No agent
            <DropdownMenu.RadioItemIndicator className="shrink-0 text-kumo-default" />
          </DropdownMenu.RadioItem>
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
};
