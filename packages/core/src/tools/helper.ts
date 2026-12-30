import type { ToolDef, ToolOutcome } from "../types.js";
import { str, truncate } from "./util.js";

/** Estado mínimo del ayudante que necesita la herramienta. */
export interface HelperToolStatus {
  state: string;
  modelId?: string;
  baseURL?: string;
  /** Endpoint loopback interno; el servidor lo prefiere a la URL publicada. */
  localURL?: string;
}

const SYSTEM =
  "Eres el ayudante local de Fragua que se ejecuta en RAM/CPU. " +
  "Responde en el idioma del usuario, breve y directo. " +
  "No tienes acceso a archivos, herramientas ni imágenes: si falta contexto, dilo.";

/**
 * Herramienta opcional `ask_helper`: el modelo principal decide cuándo
 * consultar al ayudante cargado en RAM. No es un router ni un fallback: la
 * llamada se ve en el timeline como cualquier otra tool.
 */
export interface AskHelperToolOptions {
  /**
   * Toma una ranura del semáforo del ayudante (F5). Devuelve la función para
   * liberarla. Si se omite, la llamada no pasa por cola.
   */
  acquireSlot?: (signal: AbortSignal) => Promise<() => void>;
}

export function createAskHelperTool(
  getStatus: () => HelperToolStatus,
  opts: AskHelperToolOptions = {},
): ToolDef {
  return {
    name: "ask_helper",
    description:
      "Consulta al modelo ayudante cargado en RAM/CPU cuando el modelo principal " +
      "decida que le conviene una segunda opinión o un cálculo rápido. " +
      "Solo devuelve texto: el ayudante no tiene herramientas, archivos ni visión. " +
      "Haz una pregunta concreta y autosuficiente.",
    mutating: false,
    schema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Pregunta o texto completo que debe responder el ayudante",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    title: (a) => `consultar ayudante: ${truncate(String(a.prompt ?? "?"), 72)}`,
    async run(args, ctx): Promise<ToolOutcome> {
      const prompt = str(args, "prompt").trim();
      if (!prompt) throw new Error("El prompt para el ayudante no puede estar vacío");
      const status = getStatus();
      const endpoint = status.localURL ?? status.baseURL;
      if (status.state !== "ready" || !endpoint || !status.modelId) {
        throw new Error(
          status.state === "loading"
            ? "El ayudante en RAM todavía se está cargando."
            : "El ayudante en RAM no está cargado. Pide al owner/admin que lo cargue en Modelos locales.",
        );
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 120_000);
      timer.unref?.();
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal.aborted) onAbort();

      let releaseSlot: (() => void) | undefined;
      try {
        if (opts.acquireSlot) {
          releaseSlot = await opts.acquireSlot(controller.signal);
        }
        const res = await fetch(`${endpoint}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            model: status.modelId,
            messages: [
              { role: "system", content: SYSTEM },
              { role: "user", content: prompt },
            ],
            stream: false,
            temperature: 0.2,
            max_tokens: 1024,
          }),
        });
        if (!res.ok) {
          const detail = truncate((await res.text().catch(() => "")).trim(), 400);
          throw new Error(
            `El ayudante respondió HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
          );
        }
        const json = (await res.json()) as {
          choices?: { message?: { content?: unknown } }[];
        };
        const content = json.choices?.[0]?.message?.content;
        const text = typeof content === "string" ? content.trim() : "";
        if (!text) throw new Error("El ayudante no devolvió texto");
        return {
          content: text,
          data: { helper: status.modelId, chars: text.length },
        };
      } catch (err) {
        if (timedOut) throw new Error("El ayudante tardó demasiado (120 s)");
        throw err;
      } finally {
        releaseSlot?.();
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
