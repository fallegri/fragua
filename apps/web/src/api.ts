import { ApiError, classifyHttpError, classifyNetworkError } from "./errors.js";
import type {
  AgentEvent,
  AuditEntry,
  AuthState,
  AgentProfile,
  BrowseResult,
  ChatAttachment,
  ChatMessage,
  ConcurrencyConfig,
  ConfigPatch,
  EscalationConfig,
  FileClaim,
  HardwareReport,
  HelperConfig,
  HelperConfigPatch,
  GpuUsage,
  Info,
  Invite,
  LlamaInstallState,
  LlamaUpdateInfo,
  LocalModel,
  Mode,
  ModelInfo,
  MergeDiffResult,
  MergeRequest,
  OrchestrationPlanItem,
  ParallelEstimateResult,
  Project,
  ProjectManifest,
  ProjectMember,
  ProjectRole,
  QueueSnapshot,
  RoutingEvent,
  RoutingStats,
  RuntimeStatus,
  ScopeExpansion,
  VerifyConfig,
  ServerRole,
  Session,
  SprintCloseResult,
  SprintPushResult,
  SprintStatusView,
  TaskScopeInfo,
  TreeNode,
  User,
  UserProvider,
  UserProviderKind,
  UserProviderModel,
} from "./types.js";

function browserOnline(): boolean | undefined {
  return typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
    ? navigator.onLine
    : undefined;
}

/** Avisa a la UI cuando el servidor responde 401 por sesión ausente/caducada. */
function notifyUnauthorized(path: string, status: number, bodyMessage: string): void {
  if (status !== 401 || path.startsWith("/api/auth/")) return;
  if (bodyMessage && !/^no autenticado$/i.test(bodyMessage)) return;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("fragua:unauthorized"));
  }
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      // Con FormData el navegador debe poner el boundary: si forzamos
      // application/json el multipart se rompe.
      headers: init?.body instanceof FormData ? {} : { "content-type": "application/json" },
      ...init,
    });
  } catch (err) {
    const info = classifyNetworkError(err, { online: browserOnline() });
    throw new ApiError(info.kind, info.message);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const bodyMessage = errorMessage(text);
    notifyUnauthorized(path, res.status, bodyMessage);
    const info = classifyHttpError(res.status, bodyMessage, res.statusText, path);
    throw new ApiError(info.kind, info.message, res.status);
  }
  return (await res.json()) as T;
}

/** Extrae un mensaje legible de un error de la API (`{"error":"..."}`). */
function errorMessage(text: string): string {
  if (!text) return "";
  try {
    const data = JSON.parse(text) as { error?: unknown; message?: unknown };
    const msg = data.error ?? data.message;
    if (typeof msg === "string" && msg) return msg;
  } catch {
    // no era JSON: se devuelve el texto tal cual
  }
  return text.slice(0, 300);
}

export const api = {
  info: () => json<Info>("/api/info"),
  me: () => json<AuthState>("/api/auth/me"),
  login: (email: string, password: string) =>
    json<{ user: User }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  register: (email: string, name: string, password: string, invite?: string) =>
    json<{ user: User }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, name, password, ...(invite ? { invite } : {}) }),
    }),
  logout: () => json<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  invites: () => json<{ invites: Invite[] }>("/api/users/invites"),
  createInvite: (email: string, role: ServerRole = "member") =>
    json<{ invite: Invite }>("/api/users/invites", {
      method: "POST",
      body: JSON.stringify({ email: email || undefined, role }),
    }),
  revokeInvite: (token: string) =>
    json<{ ok: boolean }>(`/api/users/invites/${encodeURIComponent(token)}`, {
      method: "DELETE",
    }),
  projects: () => json<{ projects: Project[] }>("/api/projects"),
  createProject: (name: string) =>
    json<{ project: Project }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  getProject: (id: string) =>
    json<{ project: Project; role: ProjectRole | null; members: ProjectMember[] }>(
      `/api/projects/${id}`,
    ),
  addMember: (id: string, email: string, role: ProjectRole = "member") =>
    json<{ members: ProjectMember[] }>(`/api/projects/${id}/members`, {
      method: "POST",
      body: JSON.stringify({ email, role }),
    }),
  removeMember: (id: string, userId: string) =>
    json<{ members: ProjectMember[] }>(`/api/projects/${id}/members/${userId}`, {
      method: "DELETE",
    }),
  updateMember: (
    id: string,
    userId: string,
    patch: { role?: ProjectRole; specialties?: string[]; capabilities?: string[] },
  ) =>
    json<{ member: ProjectMember | null; members: ProjectMember[] }>(
      `/api/projects/${id}/members/${userId}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  getManifest: (id: string) =>
    json<{ manifest: ProjectManifest; exists: boolean; error: string | null }>(
      `/api/projects/${id}/manifest`,
    ),
  putManifest: (id: string, manifest: ProjectManifest) =>
    json<{ manifest: ProjectManifest; manifestCommit: boolean }>(
      `/api/projects/${id}/manifest`,
      { method: "PUT", body: JSON.stringify(manifest) },
    ),
  profiles: (id: string) =>
    json<{
      profiles: AgentProfile[];
      domains: Record<string, { write: string[] }>;
      specialties: string[];
    }>(`/api/projects/${id}/profiles`),
  orchestrate: (
    id: string,
    input: {
      title?: string;
      tasks: { title: string; specialty: string; paths?: string[]; model?: string; mode?: Mode }[];
    },
  ) =>
    json<{ plan: OrchestrationPlanItem[]; tasks: Session[]; sessions: Session[] }>(
      `/api/projects/${id}/orchestrate`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  taskScope: (taskId: string) => json<TaskScopeInfo>(`/api/tasks/${taskId}/scope`),
  requestScopeExpansion: (taskId: string, paths: string[], reason: string) =>
    json<{ expansion: ScopeExpansion }>(`/api/tasks/${taskId}/scope/expand`, {
      method: "POST",
      body: JSON.stringify({ paths, reason }),
    }),
  approveScopeExpansion: (taskId: string, expansionId?: string, ttlMs?: number) =>
    json<{ expansion: ScopeExpansion; scope: TaskScopeInfo["scope"]; expiresAt: string }>(
      `/api/tasks/${taskId}/scope/approve`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(expansionId ? { expansionId } : {}),
          ...(ttlMs ? { ttlMs } : {}),
        }),
      },
    ),
  rejectScopeExpansion: (taskId: string, expansionId?: string, reason?: string) =>
    json<{ expansion: ScopeExpansion }>(`/api/tasks/${taskId}/scope/reject`, {
      method: "POST",
      body: JSON.stringify({
        ...(expansionId ? { expansionId } : {}),
        ...(reason ? { reason } : {}),
      }),
    }),
  models: () =>
    json<{
      models: ModelInfo[];
      local: LocalModel[];
      runtime: RuntimeStatus;
      helper: RuntimeStatus;
      helperConfig: HelperConfig;
      llamaUpdate: LlamaUpdateInfo;
      llamaInstall: LlamaInstallState;
      queue: QueueSnapshot;
      concurrency: ConcurrencyConfig;
    }>("/api/models"),
  queue: () => json<{ queue: QueueSnapshot }>("/api/queue"),
  routingEvents: (params: { sessionId?: string; projectId?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.sessionId) query.set("sessionId", params.sessionId);
    if (params.projectId) query.set("projectId", params.projectId);
    if (params.limit) query.set("limit", String(params.limit));
    const qs = query.toString();
    return json<{ events: RoutingEvent[]; stats: RoutingStats }>(
      `/api/routing/events${qs ? `?${qs}` : ""}`,
    );
  },
  parallelEstimate: (params: { modelId?: string; parallel?: number; context?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.modelId) query.set("modelId", params.modelId);
    if (params.parallel !== undefined) query.set("parallel", String(params.parallel));
    if (params.context !== undefined) query.set("context", String(params.context));
    const qs = query.toString();
    return json<ParallelEstimateResult>(
      `/api/models/parallel-estimate${qs ? `?${qs}` : ""}`,
    );
  },
  browseModels: (path?: string) =>
    json<BrowseResult>(
      `/api/models/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  checkLlamaUpdate: () =>
    json<{ llamaUpdate: LlamaUpdateInfo }>("/api/models/binary/check-update", {
      method: "POST",
    }),
  installBinary: (backend: "auto" | "cuda" | "vulkan" | "cpu" = "auto") =>
    json<{ started: boolean }>("/api/models/binary/install", {
      method: "POST",
      body: JSON.stringify({ backend }),
    }),
  sessions: () => json<{ sessions: Session[] }>("/api/sessions"),
  createSession: (model: string, mode: Mode, projectId?: string | null) =>
    json<{ session: Session }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ model, mode, ...(projectId ? { projectId } : {}) }),
    }),
  createTask: (
    projectId: string,
    input: {
      title?: string;
      model?: string;
      mode?: Mode;
      scope?: Record<string, unknown>;
      specialties?: string[];
      paths?: string[];
    },
  ) =>
    json<{ task: Session; session: Session }>(`/api/projects/${projectId}/tasks`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  tasks: (projectId: string) =>
    json<{ tasks: Session[] }>(`/api/projects/${projectId}/tasks`),
  claims: (projectId: string) =>
    json<{ claims: FileClaim[] }>(`/api/projects/${projectId}/claims`),
  releaseClaim: (projectId: string, pathKey: string, reason?: string) =>
    json<{ ok: boolean; broken: boolean; claim: FileClaim }>(
      `/api/projects/${projectId}/claims/${encodeURIComponent(pathKey)}/release`,
      {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      },
    ),
  requestClaim: (projectId: string, pathKey: string) =>
    json<{ ok: boolean; holder: FileClaim }>(
      `/api/projects/${projectId}/claims/${encodeURIComponent(pathKey)}/request`,
      { method: "POST" },
    ),
  audit: (projectId: string, limit = 200) =>
    json<{ entries: AuditEntry[] }>(`/api/projects/${projectId}/audit?limit=${limit}`),
  merges: (projectId: string) =>
    json<{ merges: MergeRequest[] }>(`/api/projects/${projectId}/merges`),
  openMerge: (projectId: string, sessionId: string) =>
    json<{ merge: MergeRequest }>(`/api/projects/${projectId}/merges`, {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    }),
  mergeDiff: (projectId: string, mergeId: string) =>
    json<MergeDiffResult>(`/api/projects/${projectId}/merges/${mergeId}/diff`),
  approveMerge: (projectId: string, mergeId: string) =>
    json<{ merge: MergeRequest }>(`/api/projects/${projectId}/merges/${mergeId}/approve`, {
      method: "POST",
    }),
  rejectMerge: (projectId: string, mergeId: string) =>
    json<{ merge: MergeRequest }>(`/api/projects/${projectId}/merges/${mergeId}/reject`, {
      method: "POST",
    }),
  queueMerge: (projectId: string, mergeId: string) =>
    json<{ merge: MergeRequest }>(`/api/projects/${projectId}/merges/${mergeId}/queue`, {
      method: "POST",
    }),
  cancelMerge: (projectId: string, mergeId: string) =>
    json<{ merge: MergeRequest }>(`/api/projects/${projectId}/merges/${mergeId}/cancel`, {
      method: "POST",
    }),
  sprints: (projectId: string) =>
    json<SprintStatusView>(`/api/projects/${projectId}/sprints`),
  startSprint: (projectId: string, name?: string) =>
    json<{ sprint: SprintStatusView["sprints"][number] }>(
      `/api/projects/${projectId}/sprints`,
      {
        method: "POST",
        body: JSON.stringify(name?.trim() ? { name } : {}),
      },
    ),
  closeSprint: (projectId: string, sprintId?: string) =>
    json<SprintCloseResult>(`/api/projects/${projectId}/sprints/close`, {
      method: "POST",
      body: JSON.stringify(sprintId ? { sprintId } : {}),
    }),
  setRemote: (projectId: string, url: string | null) =>
    json<{ remoteUrl: string | null }>(`/api/projects/${projectId}/remote`, {
      method: "PUT",
      body: JSON.stringify({ url }),
    }),
  pushSprint: (projectId: string, sprintId?: string) =>
    json<SprintPushResult>(`/api/projects/${projectId}/sprints/push`, {
      method: "POST",
      body: JSON.stringify(sprintId ? { sprintId } : {}),
    }),
  getSession: (id: string) =>
    json<{ session: Session; messages: ChatMessage[]; running?: boolean }>(
      `/api/sessions/${id}`,
    ),
  patchSession: (id: string, patch: Partial<Pick<Session, "title" | "model" | "mode">>) =>
    json<{ session: Session }>(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteSession: (id: string) =>
    json<{ ok: boolean }>(`/api/sessions/${id}`, { method: "DELETE" }),
  uploadAttachments: (sessionId: string, files: File[]) => {
    const form = new FormData();
    for (const file of files) form.append("files", file);
    return json<{ attachments: ChatAttachment[] }>(
      `/api/sessions/${sessionId}/attachments`,
      { method: "POST", body: form },
    );
  },
  myProviders: () => json<{ providers: UserProvider[] }>("/api/me/providers"),
  createProvider: (input: {
    label: string;
    kind: UserProviderKind;
    baseUrl: string;
    apiKey?: string;
    models: UserProviderModel[];
  }) =>
    json<{ provider: UserProvider }>("/api/me/providers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateProvider: (
    id: string,
    patch: Partial<{
      label: string;
      kind: UserProviderKind;
      baseUrl: string;
      apiKey: string;
      models: UserProviderModel[];
    }>,
  ) =>
    json<{ provider: UserProvider }>(`/api/me/providers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteProvider: (id: string) =>
    json<{ ok: boolean }>(`/api/me/providers/${id}`, { method: "DELETE" }),
  testProvider: (id: string) =>
    json<{ ok: boolean; ms?: number; models?: string[]; error?: string; note?: string }>(
      `/api/me/providers/${id}/test`,
      { method: "POST" },
    ),
  workspace: (projectOrSession?: { projectId?: string; sessionId?: string }) => {
    const params = new URLSearchParams();
    if (projectOrSession?.projectId) params.set("projectId", projectOrSession.projectId);
    if (projectOrSession?.sessionId) params.set("sessionId", projectOrSession.sessionId);
    const query = params.toString();
    return json<{ root: string; entries: TreeNode[] }>(
      `/api/workspace${query ? `?${query}` : ""}`,
    );
  },
  downloadModel: (id: string) =>
    json<{ started: boolean }>(`/api/models/${id}/download`, { method: "POST" }),
  cancelModel: (id: string) =>
    json<{ ok: boolean }>(`/api/models/${id}/cancel`, { method: "POST" }),
  loadModel: (id: string) =>
    json<{ started: boolean }>(`/api/models/${id}/load`, { method: "POST" }),
  unloadModel: () => json<{ ok: boolean }>("/api/models/unload", { method: "POST" }),
  stopService: () => json<{ ok: boolean }>("/api/models/stop", { method: "POST" }),
  gpu: () => json<{ usage: GpuUsage | null; detectedAt: number }>("/api/gpu"),
  setHelperConfig: (patch: HelperConfigPatch) =>
    json<{ helperConfig: HelperConfig }>("/api/models/helper/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  loadHelper: () =>
    json<{ started: boolean }>("/api/models/helper/load", { method: "POST" }),
  unloadHelper: () =>
    json<{ ok: boolean }>("/api/models/helper/unload", { method: "POST" }),
  deleteModel: (id: string) =>
    json<{ ok: boolean }>(`/api/models/${id}`, { method: "DELETE" }),
  customModel: (repo: string, mmproj?: string) =>
    json<{ model: LocalModel }>("/api/models/custom", {
      method: "POST",
      body: JSON.stringify({ repo, mmproj }),
    }),
  importModel: (path: string, mmprojPath?: string, label?: string) =>
    json<{ model: LocalModel }>("/api/models/import", {
      method: "POST",
      body: JSON.stringify({ path, mmprojPath, label }),
    }),
  hardware: () => json<HardwareReport>("/api/hardware"),
  approve: (runId: string, approvalId: string, approved: boolean) =>
    json<{ ok: boolean }>(`/api/runs/${runId}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvalId, approved }),
    }),
  cancel: (runId: string) =>
    json<{ ok: boolean }>(`/api/runs/${runId}/cancel`, { method: "POST" }),
  patchConfig: (patch: ConfigPatch) =>
    json<{ config: unknown }>("/api/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
};

export async function streamChat(
  sessionId: string,
  body: {
    text: string;
    model?: string;
    mode?: Mode;
    attachments?: Pick<ChatAttachment, "name" | "path">[];
  },
  onEvent: (event: AgentEvent) => void,
): Promise<void> {
  const path = `/api/sessions/${sessionId}/chat`;
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const info = classifyNetworkError(err, { online: browserOnline() });
    throw new ApiError(info.kind, info.message);
  }
  if (!res.ok || !res.body) {
    const bodyMessage = errorMessage(await res.text().catch(() => ""));
    notifyUnauthorized(path, res.status, bodyMessage);
    const info = classifyHttpError(res.status, bodyMessage, res.statusText, path);
    throw new ApiError(info.kind, info.message, res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (err) {
      const info = classifyNetworkError(err, { stream: true, online: browserOnline() });
      throw new ApiError(info.kind, info.message);
    }
    const { done, value } = chunk;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try {
        onEvent(JSON.parse(data) as AgentEvent);
      } catch {
        // ignore malformed frames
      }
    }
  }
}
