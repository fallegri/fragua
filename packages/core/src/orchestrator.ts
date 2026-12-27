import {
  ScopeError,
  buildTaskScope,
  writeForSpecialties,
  writesOverlap,
  type ProjectManifest,
  type RequiredCapability,
} from "./manifest.js";
import type { Scope } from "./policy.js";

/** Perfil de agente derivado de una especialidad y del manifiesto (F2.4). */
export interface AgentProfile {
  id: string;
  specialty: string;
  domains: string[];
  write: string[];
  tools: string[];
  maxSteps: number;
}

export interface OrchestrationTaskRequest {
  title?: string;
  specialty?: string;
  paths?: string[];
  model?: string;
  mode?: "plan" | "build";
}

export interface OrchestrationPlanItem {
  title: string;
  specialty: string;
  domains: string[];
  write: string[];
  scope: Scope;
  profile: AgentProfile;
}

export interface OrchestrationOptions {
  availableTools: string[];
  maxSteps?: number;
  /** Límite de tareas por plan (por defecto 20). */
  maxTasks?: number;
}

function profileTools(availableTools: string[]): string[] {
  return availableTools.filter((tool) => tool !== "run_bash");
}

function profileForDomain(
  manifest: ProjectManifest,
  specialty: string,
  availableTools: string[],
  maxSteps: number,
): AgentProfile {
  const { write, domains } = writeForSpecialties(manifest, [specialty]);
  return {
    id: `agent-${specialty}`,
    specialty,
    domains,
    write,
    tools: profileTools(availableTools),
    maxSteps,
  };
}

/** Perfiles de agente para cada dominio del manifiesto (y alias solicitados). */
export function listAgentProfiles(
  manifest: ProjectManifest,
  availableTools: string[],
  maxSteps = 40,
): AgentProfile[] {
  const seen = new Set<string>();
  const profiles: AgentProfile[] = [];
  for (const name of Object.keys(manifest.domains)) {
    if (seen.has(name)) continue;
    seen.add(name);
    profiles.push(profileForDomain(manifest, name, availableTools, maxSteps));
  }
  return profiles;
}

export function buildAgentProfile(
  manifest: ProjectManifest,
  specialty: string,
  availableTools: string[],
  maxSteps = 40,
): AgentProfile {
  const token = specialty.trim().toLowerCase();
  const { domains } = writeForSpecialties(manifest, [token]);
  if (!domains.length) {
    const available = Object.keys(manifest.domains).join(", ") || "(el manifiesto no define dominios)";
    throw new ScopeError(
      400,
      `la especialidad «${specialty}» no tiene dominio en el manifiesto (dominios: ${available})`,
    );
  }
  return profileForDomain(manifest, token, availableTools, maxSteps);
}

/**
 * Plan del orquestador: convierte una lista de tareas con especialidad en
 * scopes disjuntos derivados del manifiesto. Falla antes de crear nada si dos
 * tareas se solapan (hay que dividirlas por frontera de contrato).
 */
export function planOrchestration(
  manifest: ProjectManifest,
  requests: OrchestrationTaskRequest[],
  opts: OrchestrationOptions,
): OrchestrationPlanItem[] {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new ScopeError(400, "el plan necesita al menos una tarea en «tasks»");
  }
  const maxTasks = opts.maxTasks ?? 20;
  if (requests.length > maxTasks) {
    throw new ScopeError(400, `el plan supera el máximo de ${maxTasks} tareas`);
  }
  if (!Object.keys(manifest.domains).length) {
    throw new ScopeError(400, "el manifiesto del proyecto no define «domains»; no se puede repartir");
  }
  const maxSteps = opts.maxSteps ?? 40;
  const plan: OrchestrationPlanItem[] = [];
  for (let i = 0; i < requests.length; i++) {
    const req = requests[i]!;
    const title = typeof req.title === "string" ? req.title.trim() : "";
    if (!title) throw new ScopeError(400, `tasks[${i}].title es obligatorio`);
    const specialty = typeof req.specialty === "string" ? req.specialty.trim().toLowerCase() : "";
    if (!specialty) {
      throw new ScopeError(400, `tasks[${i}].specialty es obligatorio (${Object.keys(manifest.domains).join(", ")})`);
    }
    const profile = buildAgentProfile(manifest, specialty, opts.availableTools, maxSteps);
    const derived = buildTaskScope({
      manifest,
      specialties: [specialty],
      paths: Array.isArray(req.paths) ? req.paths : undefined,
      availableTools: opts.availableTools,
    });
    if (!derived.restricted || derived.scope.write.length === 0) {
      throw new ScopeError(400, `tasks[${i}] (${specialty}) no produjo un writeSet de dominio`);
    }
    plan.push({
      title,
      specialty,
      domains: derived.domains,
      write: derived.scope.write,
      scope: derived.scope,
      profile,
    });
  }
  for (let i = 0; i < plan.length; i++) {
    for (let j = i + 1; j < plan.length; j++) {
      const a = plan[i]!;
      const b = plan[j]!;
      if (writesOverlap(a.write, b.write)) {
        throw new ScopeError(
          409,
          `writeSet solapado entre «${a.title}» (${a.specialty}) y «${b.title}» (${b.specialty}); ` +
            `divide el trabajo por frontera de contrato`,
        );
      }
    }
  }
  return plan;
}

export interface MergeRequirementView extends RequiredCapability {
  satisfiedBy: string[];
}
