export interface LocalModel {
  id: string;
  label: string;
  repo: string;
  /** File inside the HuggingFace repo (or basename for imported files). */
  file: string;
  context: number;
  /** Approximate download size in bytes. */
  sizeBytes?: number;
  /** Absolute path of a GGUF the user already has on disk. */
  filePath?: string;
  /** mmproj GGUF inside the HuggingFace repo (vision encoder). */
  mmprojFile?: string;
  /** Absolute path of an mmproj the user already has on disk. */
  mmprojPath?: string;
  /** Approximate or exact size of the mmproj file. */
  mmprojSizeBytes?: number;
  /** The model accepts images (requires a loaded mmproj). */
  vision?: boolean;
  downloaded?: boolean;
  /** A download is running right now; `progress` is live. */
  downloading?: boolean;
  /** Imported file no longer exists on disk. */
  missing?: boolean;
  /** Main GGUF is present but its mmproj is missing or incomplete. */
  mmprojMissing?: boolean;
  progress?: number;
  error?: string;
}

export type RuntimeState = "idle" | "loading" | "ready" | "error";

export interface RuntimeStatus {
  state: RuntimeState;
  modelId?: string;
  /** Nombre visible del modelo (label) y ruta del GGUF cargado. */
  modelLabel?: string;
  modelFile?: string;
  port?: number;
  /** Endpoint publicado: usa la IP de LAN detectada (para otros equipos). */
  baseURL?: string;
  /** Endpoint loopback interno (`http://127.0.0.1:<port>/v1`) para el servidor. */
  localURL?: string;
  /** PID del proceso `llama-server` mientras está vivo. */
  pid?: number;
  /** ISO de inicio de la carga actual (para uptime). */
  startedAt?: string;
  context?: number;
  ngl?: number;
  /** Ranuras `--parallel` con las que se cargó llama-server (F5). */
  parallel?: number;
  threads?: number;
  error?: string;
  log: string[];
}

export interface DownloadProgress {
  received: number;
  total?: number;
}
