import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import NodeInspector from "../src/node-inspector";
import SchemaCardEditor from "../src/schema-cards";

it("keeps the graph input schema and editor in sync when adding and renaming a field", () => {
  const [schema, setSchema] = createSignal<unknown>({});
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() =>
    <SchemaCardEditor schema={schema()} onChange={setSchema} testId="inputs" />, root);
  try {
    root.querySelector("button")!.click();
    expect(schema()).toMatchObject({ properties: { field_1: { type: "string" } } });
    const name = root.querySelector<HTMLInputElement>('[data-testid="graph-schema-field-name-0"]')!;
    name.value = "topic";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(schema()).toMatchObject({ properties: { topic: { type: "string" } } });
    expect(schema()).not.toHaveProperty("properties.field_1");
  } finally {
    dispose();
    root.remove();
  }
});

it("shows config errors until the editor receives corrected JSON", () => {
  const [text, setText] = createSignal("{");
  const [error, setError] = createSignal("Invalid config");
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <NodeInspector
    node={{ id: "start", type: "trigger", kind: "manual", config: {}, onError: { action: "fail" } }}
    configText={text()} configError={error()} catalog={{ personas: [], tools: [] }}
    onConfigObject={() => {}}
    onConfigText={value => {
      setText(value);
      if (value === "{}") setError("");
    }}
  />, root);
  try {
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("Invalid config");
    const editor = root.querySelector("textarea")!;
    expect(editor.value).toBe("{");
    editor.value = "{}";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    expect(text()).toBe("{}");
    expect(root.querySelector('[role="alert"]')).toBeNull();
  } finally {
    dispose();
    root.remove();
  }
});
