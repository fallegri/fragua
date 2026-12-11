import { useEffect, useRef } from "react";
import type { Item } from "../types.js";
import { ToolCard } from "./ToolCard.js";

export function Chat({
  items,
  streaming,
  workspace,
}: {
  items: Item[];
  streaming: boolean;
  workspace: string;
}) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [items, streaming]);

  if (!items.length) {
    return (
      <div className="empty">
        <div className="empty-card">
          <h1>fragua</h1>
          <p className="muted">
            Agente local-first. Workspace: <code>{workspace || "…"}</code>
          </p>
          <ul className="hints">
            <li>“Lee el README y explica la estructura del proyecto.”</li>
            <li>“Crea un script que liste los archivos grandes y ejecútalo.”</li>
            <li>“Añade tests para <code>src/utils.ts</code> y pásalos.”</li>
          </ul>
        </div>
      </div>
    );
  }

  return (
    <div className="chat">
      {items.map((item, i) => {
        if (item.kind === "user") {
          return (
            <div key={i} className="msg user">
              <div className="bubble">{item.text}</div>
            </div>
          );
        }
        if (item.kind === "assistant") {
          const last = i === items.length - 1;
          return (
            <div key={i} className="msg assistant">
              <div className="markdown">{item.text}</div>
              {last && streaming && <span className="caret" />}
            </div>
          );
        }
        if (item.kind === "error") {
          return (
            <div key={i} className="msg error">
              <strong>Error:</strong> {item.message}
            </div>
          );
        }
        return <ToolCard key={item.call.id + i} item={item} />;
      })}
      <div ref={endRef} />
    </div>
  );
}
