export type Mode = "plan" | "build";

export interface Session {
  id: string;
  title: string;
  model: string;
  mode: Mode;
  ownerId?: string | null;
  projectId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseBranch?: string | null;
  actorId?: string | null;
  actorKind?: "human" | "agent";
  scopeJson?: string | null;
  status?: "open" | "running" | "review" | "merged" | "discarded";
  created: string;
  updated: string;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ChatAttachment {
  name: string;
  path: string;
  size: number;
  kind?: "text" | "image" | "pdf";
  mime?: string;
  preview?: string;
  pages?: number;
  images?: string[];
}

export type ChatMessage =
  | { role: "user"; text: string; attachments?: ChatAttachment[] }
  | { role: "assistant"; text?: string; toolCalls?: ToolCall[] }
  | {
      role: "tool";
      results: { id: string; name: string; content: string; isError?: boolean }[];
    };

export type EscalationReason = "lint_error" | "type_error" | "test_failure" | "none";

export type AgentEvent =
  | { type: "run_start"; runId: string }
  | { type: "text"; delta: string }
  | { type: "assistant"; text?: string; toolCalls?: ToolCall[] }
  | { type: "tool_start"; call: ToolCall; title: string }
  | {
      type: "tool_end";
      call: ToolCall;
      content: string;
      isError?: boolean;
      data?: { path?: string; before?: string; after?: string } & Record<string, unknown>;
    }
  | { type: "approval"; approvalId: string; call: ToolCall; title: string }
  | { type: "error"; message: string }
  | { type: "done"; usage?: { inputTokens?: number; outputTokens?: number } }
  | {
      type: "attempt";
      attempt: number;
      maxLocalAttempts: number;
      modelRef: string;
      phase: "local" | "escalated";
    }
  | { type: "verify_start"; attempt: number; checks: string[] }
  | {
      type: "verify_end";
      attempt: number;
      ok: boolean;
      skipped?: boolean;
      reason?: EscalationReason;
      output?: string;
    }
  | {
      type: "escalation";
      reason: EscalationReason;
      localAttempts: number;
      fromModel: string;
      toModel: string;
      message?: string;
    }
  | { type: "skill_saved"; path: string; name: string }
  | {
      type: "queue";
      state: "queued" | "update" | "started" | "left";
      lane: string;
      position: number;
      active: number;
      limit: number;
      runId?: string;
      message?: string;
    };

export interface ModelInfo {
  ref: string;
  provider: string;
  model: string;
  label: string;
  local?: boolean;
  scope?: "global" | "mine";
  vision?: boolean;
}

export interface LocalModel {
  id: string;
  label: string;
  repo: string;
  file: string;
  context: number;
  sizeBytes?: number;
  filePath?: string;
  mmprojFile?: string;
  mmprojPath?: string;
  mmprojSizeBytes?: number;
  vision?: boolean;
  downloaded?: boolean;
  downloading?: boolean;
  missing?: boolean;
  mmprojMissing?: boolean;
  progress?: number;
  error?: string;
}

export interface RuntimeStatus {
  state: "idle" | "loading" | "ready" | "error";
  modelId?: string;
  modelLabel?: string;
  modelFile?: string;
  port?: number;
  baseURL?: string;
  localURL?: string;
  pid?: number;
  startedAt?: string;
  context?: number;
  ngl?: number;
  parallel?: number;
  threads?: number;
  error?: string;
  log: string[];
}

export interface HelperConfig {
  modelId?: string;
  context: number;
  threads: number;
  port: number;
  autostart: boolean;
}

export interface LocalConfig {
  llamaServerPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
  parallel?: number;
  helper?: HelperConfig;
}

export interface VerifyCommandConfig {
  name: string;
  cmd: string;
  kind?: "lint" | "type" | "test";
}

export interface VerifyConfig {
  enabled: boolean;
  commands: VerifyCommandConfig[];
  useManifestChecks: boolean;
  timeoutMs: number;
}

export interface EscalationConfig {
  model?: string | null;
}

export interface ConcurrencyConfig {
  external: number;
  helper: number;
}

/** Parche parcial de configuración F5 (PATCH /api/config). */
export interface ConfigPatch {
  workspace?: string;
  autoApprove?: boolean;
  defaultModel?: string;
  systemExtra?: string;
  local?: Partial<LocalConfig>;
  verify?: Partial<VerifyConfig>;
  escalation?: Partial<EscalationConfig>;
  concurrency?: Partial<ConcurrencyConfig>;
}

export interface QueueEntryInfo {
  id: string;
  lane: string;
  meta: Record<string, unknown>;
  enqueuedAt: string;
  waitMs: number;
}

export interface QueueLaneSnapshot {
  limit: number;
  active: number;
  queued: number;
  activeEntries: QueueEntryInfo[];
  entries: QueueEntryInfo[];
}

export interface QueueSnapshot {
  lanes: Record<string, QueueLaneSnapshot>;
  totalActive: number;
  totalQueued: number;
  at: string;
}

export interface ParallelResourceEstimate {
  parallel: number;
  context: number;
  perSlotContext: number;
  weightsBytes: number;
  kvPerSlotBytes: number;
  kvTotalBytes: number;
  overheadBytes: number;
  totalBytes: number;
}

export interface ParallelBudgetCheck {
  ok: boolean;
  budgetBytes: number;
  estimate: ParallelResourceEstimate;
  message: string;
}

export interface ParallelEstimateResult {
  estimate: ParallelResourceEstimate;
  check: ParallelBudgetCheck | null;
  warning?: string;
}

export interface RoutingEvent {
  id: string;
  projectId: string | null;
  sessionId: string | null;
  userId: string | null;
  taskId: string | null;
  phase: "design" | "code" | "ocr" | "speech";
  localAttempts: number;
  escalated: boolean;
  escalationReason: EscalationReason;
  modelUsed: string;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
}

export interface RoutingStats {
  total: number;
  escalated: number;
  escalationRate: number;
  byReason: Record<string, number>;
}

export type HelperConfigPatch = Partial<{
  modelId: string | null;
  context: number;
  threads: number;
  port: number;
  autostart: boolean;
}>;

export type LlamaUpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "not-installed"
  | "unknown"
  | "offline"
  | "error";

export interface LlamaUpdateInfo {
  status: LlamaUpdateStatus;
  installed: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error?: string;
}

export type LlamaInstallStatePhase =
  | "idle"
  | "resolving"
  | "downloading"
  | "extracting"
  | "restarting"
  | "done"
  | "error";

export interface LlamaInstallState {
  phase: LlamaInstallStatePhase;
  version?: string;
  backend?: string;
  asset?: string;
  received?: number;
  total?: number;
  progress?: number;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  restarted?: boolean;
  restartError?: string;
}

export interface GpuUsage {
  name?: string;
  usedBytes: number;
  totalBytes: number;
  temperatureC?: number;
  utilizationPct?: number;
  source: "nvidia-smi";
}

export interface BrowseEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  sizeBytes?: number;
}

export interface BrowseShortcut {
  label: string;
  path: string;
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  roots: BrowseShortcut[];
  quick: BrowseShortcut[];
  entries: BrowseEntry[];
  truncated: boolean;
}

export type RuntimeEvent =
  | { type: "status"; status: RuntimeStatus }
  | { type: "model"; model: LocalModel }
  | { type: "log"; line: string }
  | { type: "helper_status"; status: RuntimeStatus }
  | { type: "helper_log"; line: string }
  | { type: "llama_update"; update: LlamaUpdateInfo }
  | { type: "llama_install"; install: LlamaInstallState }
  | { type: "queue"; queue: QueueSnapshot };

export interface Info {
  name: string;
  version: string;
  workspace: string;
  defaultModel: string;
  autoApprove: boolean;
  runtime: RuntimeStatus;
  helper: RuntimeStatus;
  helperConfig: HelperConfig;
  llamaUpdate: LlamaUpdateInfo;
  llamaInstall: LlamaInstallState;
  binary: string | null;
  local?: LocalConfig;
  verify?: VerifyConfig;
  escalation?: EscalationConfig;
  concurrency?: ConcurrencyConfig;
  queue?: QueueSnapshot;
}

export interface GpuInfo {
  backend: string;
  name: string;
  totalBytes: number;
  freeBytes: number;
  source: "llama" | "nvidia-smi";
}

export interface HardwareProfile {
  os: string;
  cpu: { model: string; cores: number };
  ramTotalBytes: number;
  ramFreeBytes: number;
  diskFreeBytes?: number;
  gpus: GpuInfo[];
  bestGpu?: GpuInfo;
  vramBudgetBytes: number;
  notes: string[];
}

export type FitLevel = "full" | "partial" | "no";

export interface ModelFit {
  id: string;
  label: string;
  sizeBytes: number;
  context: number;
  vram: FitLevel;
  maxContext: number;
  cpuOk: boolean;
  note: string;
}

export interface HardwareReport {
  profile: HardwareProfile;
  fits: ModelFit[];
  headline: string;
}

export interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
}

export type Item =
  | { kind: "user"; text: string; attachments?: ChatAttachment[] }
  | { kind: "assistant"; text: string }
  | {
      kind: "tool";
      call: ToolCall;
      title: string;
      content?: string;
      isError?: boolean;
      data?: Record<string, unknown>;
      status: "running" | "done";
    }
  | { kind: "error"; message: string }
  | {
      kind: "attempt";
      attempt: number;
      maxLocalAttempts: number;
      modelRef: string;
      phase: "local" | "escalated";
    }
  | {
      kind: "verify";
      attempt: number;
      checks: string[];
      status: "running" | "done";
      ok?: boolean;
      skipped?: boolean;
      reason?: EscalationReason;
      output?: string;
    }
  | {
      kind: "escalation";
      reason: EscalationReason;
      localAttempts: number;
      fromModel: string;
      toModel: string;
      message?: string;
    }
  | { kind: "skill"; path: string; name: string }
  | {
      kind: "queue";
      state: "queued" | "update" | "started" | "left";
      lane: string;
      position: number;
      active: number;
      limit: number;
      message?: string;
    };

// --- Equipo (F1) -----------------------------------------------------------

export interface User {
  id: string;
  email: string;
  name: string;
  serverRole: ServerRole;
  created: string;
}

export type ServerRole = "owner" | "admin" | "member";

export type ProjectRole = "owner" | "admin" | "member";

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  workspacePath?: string;
  defaultBranch?: string;
  sprintBranch?: string;
  remoteUrl?: string | null;
  created: string;
  role?: ProjectRole;
}

export interface ProjectMember {
  user: User;
  role: ProjectRole;
  specialties: string[];
  capabilities: string[];
}

export interface Invite {
  token: string;
  email: string | null;
  role: ServerRole;
  createdBy: string;
  created: string;
  expires: string;
  usedBy: string | null;
  usedAt: string | null;
}

export interface AuthState {
  user: User | null;
  bootstrap: boolean;
}

// --- Claims y auditoría (F2.2) ---------------------------------------------

export interface FileClaim {
  projectId: string;
  pathKey: string;
  ownerKind: "human" | "agent";
  userId: string;
  sessionId: string;
  mode: "exclusive" | "shared";
  reason: string | null;
  acquired: string;
  renewed: string;
  expires: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  projectId: string | null;
  userId: string | null;
  sessionId: string | null;
  action: string;
  detail: string;
}

// --- Merge queue (F2.3) ----------------------------------------------------

export type MergeStatus = "open" | "queued" | "checking" | "merged" | "conflict" | "rejected";
export type MergeDecision = "approve" | "reject";

export interface MergeDiffFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface MergeDiffStat {
  files: MergeDiffFile[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface MergeApproval {
  mergeId: string;
  userId: string;
  decision: MergeDecision;
  created: string;
  updated: string;
  userName: string | null;
}

export interface MergeRequest {
  id: string;
  projectId: string;
  sessionId: string;
  authorId: string;
  sourceBranch: string;
  targetBranch: string;
  status: MergeStatus;
  diffStat: MergeDiffStat | null;
  conflictFiles: string[];
  checkOutput: string | null;
  lastError: string | null;
  queuedAt: string | null;
  created: string;
  updated: string;
  mergedAt: string | null;
  approvals: MergeApproval[];
  requiredApprovals?: MergeRequirement[];
  title: string | null;
  authorName: string | null;
}

export interface MergeRequirement {
  capability: string;
  patterns: string[];
  files: string[];
  satisfiedBy: string[];
}

export interface MergeDiffResult {
  merge: MergeRequest;
  diff: string;
  truncated: boolean;
  files: MergeDiffFile[];
  diffStat: MergeDiffStat;
}

// --- Especialidades, alcance y orquestador (F2.4) ---------------------------

export interface Scope {
  write: string[];
  read: string[];
  deny: string[];
  tools: string[];
  hotspots: string[];
}

export interface ManifestDomain {
  write: string[];
}

export interface ProjectManifest {
  hotspots: string[];
  domains: Record<string, ManifestDomain>;
  deny: string[];
  sensitive: string[];
  checks?: { name: string; cmd: string; kind?: "lint" | "type" | "test" }[];
}

export interface ScopeExpansion {
  id: string;
  projectId: string;
  sessionId: string;
  requestedBy: string;
  paths: string[];
  reason: string;
  requiredDomains: string[];
  status: "pending" | "approved" | "rejected";
  created: string;
  decidedBy: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
}

export interface AgentProfile {
  id: string;
  specialty: string;
  domains: string[];
  write: string[];
  tools: string[];
  maxSteps: number;
}

export interface OrchestrationPlanItem {
  title: string;
  specialty: string;
  domains: string[];
  write: string[];
  scope: Scope;
  profile: AgentProfile;
}

export interface TaskScopeInfo {
  taskId: string;
  projectId: string;
  baseScope: Scope;
  scope: Scope;
  expansions: ScopeExpansion[];
  actorKind: "human" | "agent";
  actorId: string | null;
}

// --- Sprints y publicación (F2.5) -------------------------------------------

export type SprintStatus = "active" | "closed";

export type SprintPushStageName = "main" | "tag" | "sprint";

export interface SprintPushStage {
  stage: SprintPushStageName;
  ref: string;
  status: "pending" | "ok" | "error";
  at: string | null;
  error: string | null;
}

export interface SprintView {
  id: string;
  projectId: string;
  number: number;
  name: string;
  branch: string;
  targetBranch: string;
  tag: string;
  status: SprintStatus;
  startedBy: string;
  startedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  mergeCommit: string | null;
  backupPath: string | null;
  codeownersCommit: string | null;
  startedByName: string | null;
  closedByName: string | null;
  pushStages: SprintPushStage[];
}

export interface SprintStatusView {
  active: SprintView | null;
  sprints: SprintView[];
  remoteUrl: string | null;
  branches: {
    defaultBranch: string;
    sprintBranch: string;
    taskBaseBranch: string;
  };
}

export interface SprintPushResult {
  ok: boolean;
  sprint: SprintView;
  failedStage: SprintPushStageName | null;
  error: string | null;
  skipped: SprintPushStageName[];
}

export interface SprintCloseResult {
  sprint: SprintView;
  codeowners: string;
  backupPath: string;
}

// --- Mi IA (F3) ------------------------------------------------------------

export type UserProviderKind = "openai" | "anthropic";

export interface UserProviderModel {
  id: string;
  label?: string;
  vision?: boolean;
  context?: number;
}

export interface UserProvider {
  id: string;
  userId: string;
  label: string;
  kind: UserProviderKind;
  baseUrl: string;
  models: UserProviderModel[];
  hasKey: boolean;
  created: string;
  updated: string;
}
