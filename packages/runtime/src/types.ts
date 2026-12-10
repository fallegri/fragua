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
  downloaded?: boolean;
  /** Imported file no longer exists on disk. */
  missing?: boolean;
  progress?: number;
  error?: string;
}

export type RuntimeState = "idle" | "loading" | "ready" | "error";

export interface RuntimeStatus {
  state: RuntimeState;
  modelId?: string;
  port?: number;
  baseURL?: string;
  error?: string;
  log: string[];
}

export interface DownloadProgress {
  received: number;
  total?: number;
}
