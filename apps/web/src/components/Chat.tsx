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
              <div className="bubble">
                {item.text && <div>{item.text}</div>}
                {item.attachments?.length ? (
                  <div className="msg-attachments">
                    {item.attachments.map((attachment) => (
                      <span
                        key={attachment.path}
                        className="attach-chip static"
                        title={attachment.path}
                      >
                        {attachment.kind === "image" ? "🖼" : "📎"} {attachment.name}
                        {attachment.kind === "pdf" && attachment.pages
                          ? ` · ${attachment.pages} pág.`
                          : ""}
                        <em>{formatBytes(attachment.size)}</em>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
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
        if (item.kind === "attempt") {
          return (
            <div key={i} className="circuit-row">
              <span
                className={`pill small ${item.phase === "escalated" ? "warn" : ""}`}
              >
                {item.phase === "escalated"
                  ? "Escalado"
                  : `Intento local ${item.attempt}/${item.maxLocalAttempts}`}
              </span>
              <span className="muted small">modelo: <code>{item.modelRef}</code></span>
            </div>
          );
        }
        if (item.kind === "verify") {
          const tone =
            item.status === "running" ? "warn" : item.ok ? "ok" : "bad";
          const label =
            item.status === "running"
              ? "Verificando…"
              : item.skipped
                ? "Verificación omitida"
                : item.ok
                  ? "Verificación OK"
                  : `Verificación falló (${reasonLabel(item.reason)})`;
          return (
            <div key={i} className="circuit-row column">
              <div className="circuit-line">
                <span className={`pill small ${tone}`}>{label}</span>
                <span className="muted small">intento {item.attempt}</span>
                {item.checks.length > 0 && (
                  <span className="muted small">
                    checks: {item.checks.map((c) => <code key={c}>{c}</code>)}
                  </span>
                )}
              </div>
              {item.output && (
                <details className="circuit-details">
                  <summary className="muted small">Ver salida</summary>
                  <pre className="log">{item.output}</pre>
                </details>
              )}
            </div>
          );
        }
        if (item.kind === "escalation") {
          return (
            <div key={i} className="circuit-row">
              <span className="pill small warn">Circuit Breaker</span>
              <span className="small">
                {item.message ??
                  `Escalando a ${item.toModel} tras ${item.localAttempts} intentos locales fallidos (${reasonLabel(item.reason)}).`}
              </span>
              <span className="muted small">
                <code>{item.fromModel}</code> → <code>{item.toModel}</code>
              </span>
            </div>
          );
        }
        if (item.kind === "skill") {
          return (
            <div key={i} className="circuit-row">
              <span className="pill small ok">SKILL.md guardada</span>
              <span className="small">
                <code>{item.name}</code>
              </span>
              <span className="muted small ellipsis" title={item.path}>
                {item.path}
              </span>
            </div>
          );
        }
        if (item.kind === "queue") {
          if (item.state === "left") {
            return (
              <div key={i} className="circuit-row muted small">
                <span className="pill small">cola</span>
                turno liberado ({item.lane} · {item.active}/{item.limit} activos)
              </div>
            );
          }
          return (
            <div key={i} className="circuit-row">
              <span
                className={`pill small ${item.state === "started" ? "ok" : "warn"}`}
              >
                {item.state === "started"
                  ? "Turno concedido"
                  : item.state === "queued"
                    ? "En cola"
                    : "Cola actualizada"}
              </span>
              <span className="small">
                {item.message ??
                  `carril ${item.lane} · posición ${item.position} · ${item.active}/${item.limit} activos`}
              </span>
            </div>
          );
        }
        return <ToolCard key={item.call.id + i} item={item} />;
      })}
      <div ref={endRef} />
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function reasonLabel(reason?: string): string {
  switch (reason) {
    case "lint_error":
      return "error de lint";
    case "type_error":
      return "error de tipos";
    case "test_failure":
      return "test fallido";
    case "none":
      return "sin motivo";
    default:
      return "error desconocido";
  }
}
