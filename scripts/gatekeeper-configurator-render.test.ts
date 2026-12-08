import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";
import { transpileConfiguratorModule } from "../packages/configurator-ui/build/module.ts";
import { CONFIGURATOR_MODULE_GLOBAL } from "../packages/configurator-ui/src/runtime/moduleGlobal.ts";

// A configurator module's JSX runs through the frame runtime's `h` (`transpileConfiguratorModule`),
// so a local binding named `h` silently takes its place, and the frame goes blank only once that
// branch renders. A unit test on another JSX runtime can't see it, so these run the module as the
// frame does: transpiled by the build's own transpiler and evaluated with the runtime's names.

const packagesDir = resolve("packages");

/** A rendered element: its component (a runtime name, as a string), props and children. */
type Element = { component: string; props: Record<string, unknown>; children: unknown[] };

/** The frame's `h`, as far as rendering goes: a function component is called, the rest recorded. */
function h(component: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown {
  if (typeof component === "function") return component({ ...props, children });
  return { component: String(component), props: props ?? {}, children: children.flat() } satisfies Element;
}

const RUNTIME_NAMES = ["Field", "Section", "Notice", "TextInput", "Button", "Autocomplete", "HierarchyPicker"];

/** The module's default export, transpiled and evaluated as the frame evaluates it. */
async function loadConfigurator(file: string): Promise<{ render(context: unknown): unknown }> {
  const source = await readFile(file, "utf8");
  const { script } = transpileConfiguratorModule(source, {
    fileName: file.split("/").pop()!, sourceBase: "app:///test", frontendReporting: false,
  });
  const sandbox: Record<string, unknown> = { h, Fragment: "Fragment", setTimeout, Promise };
  for (const name of RUNTIME_NAMES) sandbox[name] = name;
  sandbox.globalThis = sandbox;
  runInNewContext(script, sandbox);
  return (sandbox[CONFIGURATOR_MODULE_GLOBAL] as () => { render(context: unknown): unknown })();
}

function notices(node: unknown): Element[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(notices);
  const element = node as Element;
  return [...(element.component === "Notice" ? [element] : []), ...element.children.flatMap(notices)];
}

const text = (node: unknown): string =>
  node === null || node === undefined || typeof node === "boolean" ? ""
    : typeof node === "string" || typeof node === "number" ? String(node)
      : Array.isArray(node) ? node.map(text).join("")
        : text((node as Element).children);

describe("the InferLab Space configurator, through the frame's transpiler (FAC-408)", () => {
  it("draws an active and an inactive Space Hook, each with its standing", async () => {
    const spec = await loadConfigurator(
      join(packagesDir, "gatekeeper-inferlabops/src/configurator/space-configurator-ui.tsx"));
    const address = "inferops://acme.operations/space";
    const ui = {
      hooks: async () => [
        { types: ["invoice.overdue"], active: true },
        { types: ["deal.won", "deal.lost"], active: false,
          reason: "Bound before this Space was reconnected; bind it again to resume." },
      ],
    };
    const context = { values: { address, connected: "yes" }, setValues: () => {}, ui };
    spec.render(context); // reads the hooks once for the address
    await new Promise(resolve => setTimeout(resolve, 0));
    const drawn = notices(spec.render(context)).map(n => ({ tone: n.props.tone ?? null, text: text(n) }));
    assert.deepEqual(drawn.slice(1), [
      { tone: null, text: "Active: watches invoice.overdue." },
      { tone: "error",
        text: "Inactive: watches deal.won, deal.lost. Bound before this Space was reconnected; bind it again to resume." },
    ]);
  });
});

describe("gatekeeper configurators", () => {
  it("never bind a local name `h`, which would take the JSX factory's place", async () => {
    const offenders: string[] = [];
    for (const pkg of await readdir(packagesDir)) {
      if (!pkg.startsWith("gatekeeper-")) continue;
      const dir = join(packagesDir, pkg, "src", "configurator");
      let files: string[];
      try { files = await readdir(dir); } catch { continue; }
      for (const file of files.filter(f => f.endsWith(".tsx"))) {
        // Import statements, however many lines they take, are blanked with their line breaks kept.
        const source = (await readFile(join(dir, file), "utf8"))
          .replace(/^import\s[\s\S]*?\sfrom\s+["'][^"']+["'];?/gm, m => m.replace(/[^\n]/g, " "));
        source.split("\n").forEach((line, i) => {
          // A parameter (`h =>`, `(h)`, `(h, …)`, `(…, h)`, `h: T`) or a declaration (`const h`, `function h`).
          if (/(^|[^\w$.])h\s*=>|[(,]\s*h\s*[,):=]|\b(const|let|var|function|class)\s+h\b/.test(line))
            offenders.push(`${pkg}/src/configurator/${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    assert.deepEqual(offenders, []);
  });
});
