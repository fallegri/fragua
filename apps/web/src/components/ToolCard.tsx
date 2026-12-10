import { useState } from "react";
import type { Item } from "../types.js";
import { DiffView } from "./DiffView.js";

type ToolItem = Extract<Item, { kind: "tool" }>;

export function ToolCard({ item }: { item: ToolItem }) {
  const before = typeof item.data?.before === "string" ? (item.data.before as string) : undefined;
  const after = typeof item.data?.after === "string" ? (item.data.after as string) : undefined;
  const isEdit = before !== undefined && after !== undefined;
  const [open, setOpen] = useState(item.status === "running" || isEdit);

  return (
    <div className={`tool ${item.isError ? "tool-error" : ""}`}>
      <button className="tool-head" onClick={() => setOpen((o) => !o)}>
        <span className={`dot dot-${item.status}`} />
        <span className="tool-title">{item.title}</span>
        <span className="tool-name">{item.call.name}</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="tool-body">
          {isEdit ? (
            <DiffView before={before} after={after} />
          ) : item.content ? (
            <pre className="tool-out">{item.content}</pre>
          ) : (
            <div className="muted small">ejecutando…</div>
          )}
        </div>
      )}
    </div>
  );
}
