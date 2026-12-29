/**
 * Clasificación de errores HTTP/red para la UI (F4).
 *
 * En vez de propagar el genérico `TypeError: Failed to fetch` del navegador,
 * `api.ts` lanza `ApiError` con un mensaje concreto: servidor offline, sesión
 * caducada, permiso denegado, error HTTP del servidor, etc. Las funciones son
 * puras para poder probarlas sin navegador.
 */

export type ApiErrorKind =
  | "offline"
  | "timeout"
  | "auth"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limit"
  | "server"
  | "http";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;

  constructor(kind: ApiErrorKind, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

/** Fallos de red/socket que el navegador o Node exponen como texto. */
export const NETWORK_ERROR_PATTERN =
  /failed to fetch|fetch failed|networkerror|load failed|network request failed|econnrefused|econnreset|enotfound|eai_again|getaddrinfo|socket hang up|other side closed|econnaborted|\bterminated\b|connection refused/i;

const TIMEOUT_ERROR_PATTERN = /timed?\s*out|timeout|tard[oó] demasiado/i;

export function isNetworkErrorText(message: string): boolean {
  return NETWORK_ERROR_PATTERN.test(message);
}

/** Traduce un fallo de `fetch` (servidor caído, corte de red o timeout). */
export function classifyNetworkError(
  error: unknown,
  opts: { stream?: boolean; online?: boolean | null } = {},
): { kind: "offline" | "timeout"; message: string } {
  const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
  const raw =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error ?? "");
  if (name === "AbortError" || name === "TimeoutError" || TIMEOUT_ERROR_PATTERN.test(raw)) {
    return {
      kind: "timeout",
      message:
        "El servidor de Fragua tardó demasiado en responder (tiempo agotado). Comprueba que no esté saturado e inténtalo de nuevo.",
    };
  }
  if (opts.online === false) {
    return {
      kind: "offline",
      message:
        "Sin conexión de red: tu equipo no tiene red o está fuera de la LAN. Reconéctate e inténtalo de nuevo.",
    };
  }
  if (opts.stream) {
    return {
      kind: "offline",
      message:
        "Se perdió la conexión con el servidor de Fragua durante la respuesta. Comprueba que siga encendido y vuelve a intentarlo.",
    };
  }
  return {
    kind: "offline",
    message:
      "No se puede conectar con el servidor de Fragua: está apagado, reiniciándose o fuera de la red. Comprueba que siga encendido y que estés en la misma LAN.",
  };
}

/** Traduce un estado HTTP no-2xx conservando el mensaje específico de la API. */
export function classifyHttpError(
  status: number,
  bodyMessage: string,
  statusText = "",
  path = "",
): { kind: ApiErrorKind; message: string } {
  const body = bodyMessage.trim();
  const authEndpoint = /^\/api\/auth\/(login|register)/.test(path);

  if (status === 401) {
    const isNoAuth = !body || /^no autenticado$/i.test(body);
    if (isNoAuth && !authEndpoint) {
      return {
        kind: "auth",
        message:
          "Tu sesión ha caducado o no has iniciado sesión. Vuelve a iniciar sesión para continuar.",
      };
    }
    return {
      kind: "auth",
      message: body || "No autorizado: revisa tus credenciales e inténtalo de nuevo.",
    };
  }
  if (status === 403) {
    return {
      kind: "forbidden",
      message:
        body && body !== "sin permiso"
          ? body
          : "No tienes permiso para realizar esta acción.",
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      message: body || "El recurso solicitado no existe o ya no está disponible (404).",
    };
  }
  if (status === 409) {
    return {
      kind: "conflict",
      message:
        body || "La operación choca con el estado actual; actualiza y vuelve a intentarlo (409).",
    };
  }
  if (status === 429) {
    return {
      kind: "rate_limit",
      message:
        body || "Demasiados intentos o peticiones; espera un momento antes de reintentar (429).",
    };
  }
  if (status >= 500) {
    return {
      kind: "server",
      message: body
        ? `Error del servidor de Fragua (${status}): ${body}`
        : `Error interno del servidor de Fragua (${status}). Revisa la consola del servidor o vuelve a intentarlo.`,
    };
  }
  return {
    kind: "http",
    message:
      body ||
      `La petición no se pudo completar (HTTP ${status}${statusText ? ` ${statusText}` : ""}).`,
  };
}

/**
 * Diagnóstico de errores que llegan como evento SSE durante un chat (p. ej.
 * el modelo local se detuvo o el proveedor rechazó la API key).
 */
export function classifyAgentError(raw: string): string {
  const message = raw.trim();
  if (!message) {
    return "El modelo no devolvió un mensaje de error. Revisa el estado del servidor y del modelo.";
  }
  if (/ejecuci[oó]n cancelada/i.test(message)) return message;
  if (isNetworkErrorText(message)) {
    return "El modelo no responde: el servidor del modelo (llama-server o tu proveedor de IA) no está disponible o se detuvo. Revisa «Modelos locales» o «Mi IA» e inténtalo de nuevo.";
  }
  if (TIMEOUT_ERROR_PATTERN.test(message)) {
    return "El modelo tardó demasiado en responder. Prueba de nuevo o elige un modelo más ligero.";
  }
  if (/\b401\b|unauthorized|invalid api key|incorrect api key|api key/i.test(message)) {
    return `El proveedor de IA rechazó la petición: revisa la API key y el modelo en «Mi IA». Detalle: ${message}`;
  }
  return message;
}
