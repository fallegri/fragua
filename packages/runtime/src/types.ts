export interface LocalModel {
  id: string;
  label: string;
  repo: string;
  /** File inside the HuggingFace repo. */
  file: string;
  context: number;
  /** Approximate download size in bytes. */
  sizeBytes?: number;
  downloaded?: boolean;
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
