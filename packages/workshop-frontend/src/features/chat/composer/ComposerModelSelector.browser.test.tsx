import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { ComposerModelSelector } from "./ComposerModelSelector";
import "../../../styles.css";

const offered: AiChatAuthorInfo = {
  type: "agent",
  id: "local",
  name: "Claude (host subscription)",
  description: "Development subscription",
};

function Picker() {
  const [id, choose] = React.useState<string | null>(offered.id);
  return (
    <main className="flex h-full w-32 items-center">
      <ComposerModelSelector
        models={[offered]}
        selectedModel={id === null ? null : { id }}
        onModelChange={choose}
      />
    </main>
  );
}

it("fits the current model on a narrow screen and exposes a single checked choice", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await page.viewport(320, 640);
    flushSync(() => root.render(<Picker />));
    const toggle = page.getByRole("button", { name: "Select model" });
    const label = toggle.element().querySelector("span")!;
    await document.fonts.ready;
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
    expect(label.scrollHeight).toBeLessThanOrEqual(label.clientHeight + 1);

    await userEvent.click(toggle);
    await expect.element(page.getByRole("menu", { name: "Select model" })).toBeVisible();
    const selected = page.getByRole("menuitemradio", { name: /Claude/ });
    const off = page.getByRole("menuitemradio", { name: "No agent" });
    await expect.element(selected).toHaveAttribute("aria-checked", "true");
    await expect.element(off).toHaveAttribute("aria-checked", "false");
    expect(selected.element().closest("main")).toBe(container.querySelector("main"));
    await userEvent.click(off);
    await expect.element(toggle).toHaveTextContent("No agent");

    await userEvent.click(toggle);
    await expect.element(off).toHaveAttribute("aria-checked", "true");
    await expect.element(selected).toHaveAttribute("aria-checked", "false");
    await userEvent.keyboard("{ArrowDown}{Escape}");
    await expect.element(toggle).toHaveFocus();
    await expect.element(toggle).toHaveTextContent("No agent");

    await userEvent.click(toggle);
    await userEvent.click(selected);
    await expect.element(toggle).toHaveTextContent(offered.name);
  } finally {
    root.unmount();
    container.remove();
    await page.viewport(viewport.width, viewport.height);
  }
});
