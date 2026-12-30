import { promises as fsp } from "node:fs";
import path from "node:path";
import { streamSSE } from "hono/streaming";
import {
  ScopeError,
  buildSystemPrompt,
  imageMime,
  normalizeSpecialties,
  readProjectManifest,
  runAgent,
  runWithCircuitBreaker,
  type AgentEvent,
  type ChatAttachment,
  type Mode,
  type ModelInfo,
  type ModelTarget,
  type Project,
  type Provider,
  type QueueLease,
  type Session,
  type StreamChunk,
  type StreamRequest,
  type VerificationCommand,
} from "@fragua/core";
import type { App, RouteContext } from "./context.js";
import { extractPdfText, renderPdfPages } from "../pdf.js";
import { Run } from "../runs.js";
import {
  IMAGE_EXTENSIONS,
  previewFromText,
  readAttachmentMeta,
  readTextPreview,
  safeFileName,
  safeUploadPaths,
  uniqueFileName,
} from "./utils.js";

export function registerSessionRoutes(app: App, ctx: RouteContext): void {
  const {
    state,
    ownedSession,
    accessibleSession,
    sessionWorkspace,
    scopeForSession,
    isOwnerOrAdminFor,
    releaseSessionClaims,
    createTaskSession,
    cleanupSessionArtifacts,
    resolveModel,
    claimHeartbeatMs,
  } = ctx;

  /** Comandos de verificación determinística del Circuit Breaker (F5). */
  function verificationCommandsFor(workspace: string): VerificationCommand[] {
    const cfg = state.config.verify;
    if (!cfg.enabled) return [];
    if (cfg.commands.length) {
      return cfg.commands.map((c) => ({
        name: c.name,
        cmd: c.cmd,
        ...(c.kind ? { kind: c.kind } : {}),
      }));
    }
    if (!cfg.useManifestChecks) return [];
    const { manifest } = readProjectManifest(workspace);
    return (manifest.checks ?? []).map((c) => ({
      name: c.name,
      cmd: c.cmd,
      ...(c.kind ? { kind: c.kind } : {}),
    }));
  }

  /** Carril del semáforo según el modelo elegido. */
  function laneForModel(info: ModelInfo, providerId: string): string {
    if (info.local === true || providerId === "local" || info.provider === "local") {
      return "local";
    }
    if (info.provider === "helper" || providerId === "helper") return "helper";
    return "external";
  }

  // --- Sesiones (propias + chats compartidos de proyectos) -----------------

  app.get("/api/sessions", (c) => {
    const user = c.get("user");
    const projectIds = user
      ? state.team.listProjectsForUser(user.id).map((p) => p.id)
      : [];
    return c.json({ sessions: state.sessions.list(user?.id ?? null, projectIds) });
  });

  app.post("/api/sessions", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => ({}))) as {
      model?: string;
      mode?: Mode;
      title?: string;
      projectId?: string | null;
      scope?: unknown;
      specialties?: unknown;
      paths?: unknown;
    };
    let project: Project | null = null;
    if (body.projectId) {
      if (!user) {
        return c.json({ error: "necesitas una cuenta para tareas de proyecto" }, 401);
      }
      project = state.team.getProject(body.projectId) ?? null;
      if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
      if (!state.team.getMembership(project.id, user.id)) {
        return c.json({ error: "sin acceso al proyecto" }, 403);
      }
    }
    if (project && user) {
      let paths: string[] | undefined;
      if (body.paths !== undefined) {
        if (!Array.isArray(body.paths) || body.paths.some((p) => typeof p !== "string")) {
          return c.json({ error: "«paths» debe ser una lista de strings" }, 400);
        }
        paths = body.paths as string[];
      }
      try {
        const session = createTaskSession({
          user,
          project,
          title: body.title,
          model: body.model,
          mode: body.mode,
          scope: body.scope,
          specialties:
            body.specialties !== undefined
              ? normalizeSpecialties(body.specialties)
              : undefined,
          paths,
        });
        return c.json({ session }, 201);
      } catch (err) {
        if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const session = state.sessions.create({
      model: body.model || state.config.defaultModel,
      mode: body.mode === "plan" ? "plan" : "build",
      title: body.title,
      ownerId: user?.id ?? null,
      actorId: user?.id ?? null,
      actorKind: "human",
    });
    return c.json({ session }, 201);
  });

  app.get("/api/sessions/:id", (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const running = [...state.runs.values()].some((run) => run.sessionId === session.id);
    return c.json({ session, messages: state.sessions.messages(session.id), running });
  });

  app.patch("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const session = accessibleSession(c, id);
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<{
      title: string;
      model: string;
      mode: Mode;
    }>;
    const patch: Partial<Pick<Session, "title" | "model" | "mode">> = {};
    if (typeof body.title === "string") patch.title = body.title;
    if (typeof body.model === "string" && body.model.trim()) patch.model = body.model;
    if (body.mode === "plan" || body.mode === "build") patch.mode = body.mode;
    state.sessions.update(id, patch);
    return c.json({ session: state.sessions.get(id) });
  });

  app.delete("/api/sessions/:id", (c) => {
    const id = c.req.param("id");
    const session = ownedSession(c, id);
    if (!session) return c.json({ error: "no encontrada" }, 404);
    state.sessions.delete(id);
    cleanupSessionArtifacts(session);
    return c.json({ ok: true });
  });

  const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
  const MAX_ATTACHMENTS = 5;

  /**
   * Sube archivos a `<workspace>/.fragua/uploads/<sesión>/`. Se guardan en el
   * workspace a propósito: así el agente puede leerlos con read_file/bash.
   */
  app.post("/api/sessions/:id/attachments", async (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const workspace = sessionWorkspace(session);

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ error: "se esperaba multipart/form-data" }, 400);
    }
    const files = form
      .getAll("files")
      .filter((value): value is File => typeof value !== "string");
    if (!files.length) return c.json({ error: "no se recibió ningún archivo" }, 400);
    if (files.length > MAX_ATTACHMENTS) {
      return c.json({ error: `máximo ${MAX_ATTACHMENTS} archivos por mensaje` }, 400);
    }

    const dir = path.join(workspace, ".fragua", "uploads", session.id);
    await fsp.mkdir(dir, { recursive: true });

    const saved: ChatAttachment[] = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        return c.json({ error: `"${file.name}" supera el límite de 20 MB` }, 400);
      }
      const filename = await uniqueFileName(dir, safeFileName(file.name));
      const data = Buffer.from(await file.arrayBuffer());
      await fsp.writeFile(path.join(dir, filename), data);
      saved.push(
        await describeAttachment({
          dir,
          filename,
          displayName: file.name || filename,
          data,
          workspace,
          sessionId: session.id,
        }),
      );
    }
    return c.json({ attachments: saved });
  });

  /**
   * Inspecciona el archivo recién subido: detecta imágenes, extrae texto de
   * PDFs y, si es un escaneo, renderiza sus primeras páginas para visión.
   */
  async function describeAttachment(opts: {
    dir: string;
    filename: string;
    displayName: string;
    data: Buffer;
    workspace: string;
    sessionId: string;
  }): Promise<ChatAttachment> {
    const { dir, filename, displayName, data, workspace, sessionId } = opts;
    const rel = (name: string) =>
      path.posix.join(".fragua", "uploads", sessionId, name);
    const ext = path.extname(filename).toLowerCase();
    const base: ChatAttachment = {
      name: displayName,
      path: rel(filename),
      size: data.length,
    };

    if (IMAGE_EXTENSIONS.has(ext)) {
      return { ...base, kind: "image", mime: imageMime(filename) };
    }

    if (ext === ".pdf") {
      const text = await extractPdfText(data);
      const preview = previewFromText(text.text);
      if (preview) {
        await fsp.writeFile(path.join(dir, `${filename}.txt`), text.text, "utf8");
      }
      const rendered = await renderPdfPages(data, filename, dir, workspace);
      const attachment: ChatAttachment = {
        ...base,
        kind: "pdf",
        mime: "application/pdf",
        ...(preview ? { preview } : {}),
        ...(text.pages || rendered.pages
          ? { pages: text.pages || rendered.pages }
          : {}),
        ...(rendered.images.length ? { images: rendered.images } : {}),
      };
      // El PDF es caro de analizar: guardamos el resultado para los mensajes
      // siguientes sin repetir la extracción.
      await fsp
        .writeFile(
          path.join(dir, `${filename}.meta.json`),
          JSON.stringify({
            kind: attachment.kind,
            mime: attachment.mime,
            preview: attachment.preview,
            pages: attachment.pages,
            images: attachment.images,
            extracted: Boolean(preview),
          }),
          "utf8",
        )
        .catch(() => undefined);
      return attachment;
    }

    const preview = await readTextPreview(path.join(dir, filename), data.length);
    return { ...base, kind: "text", ...(preview ? { preview } : {}) };
  }

  /** Valida los adjuntos enviados en el chat y recupera su metadatos. */
  async function collectAttachments(
    sessionId: string,
    requested: { name?: string; path?: string }[] | undefined,
    workspace: string,
  ): Promise<ChatAttachment[]> {
    if (!requested?.length) return [];
    const uploadDir = path.join(workspace, ".fragua", "uploads", sessionId);
    const out: ChatAttachment[] = [];

    for (const item of requested.slice(0, MAX_ATTACHMENTS)) {
      if (typeof item?.path !== "string") continue;
      const full = path.resolve(workspace, item.path);
      // Solo archivos subidos para ESTA sesión: evita leer rutas arbitrarias.
      const relToUploads = path.relative(uploadDir, full);
      if (!relToUploads || relToUploads.startsWith("..") || path.isAbsolute(relToUploads)) {
        continue;
      }
      let info;
      try {
        info = await fsp.stat(full);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;

      const base: ChatAttachment = {
        name: typeof item.name === "string" && item.name ? item.name : path.basename(full),
        path: path.relative(workspace, full).split(path.sep).join("/"),
        size: info.size,
      };
      const meta = await readAttachmentMeta(uploadDir, path.basename(full));
      if (meta) {
        const images = safeUploadPaths(meta.images, uploadDir, workspace);
        out.push({
          ...base,
          kind: meta.kind === "pdf" ? "pdf" : meta.kind === "image" ? "image" : "text",
          ...(meta.mime ? { mime: meta.mime } : {}),
          ...(meta.preview?.trim() ? { preview: meta.preview } : {}),
          ...(typeof meta.pages === "number" ? { pages: meta.pages } : {}),
          ...(images.length ? { images } : {}),
        });
        continue;
      }

      const ext = path.extname(full).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        out.push({ ...base, kind: "image", mime: imageMime(full) });
        continue;
      }
      if (ext === ".pdf") {
        // PDF subido antes de este cambio: se extrae ahora (una sola vez).
        const data = await fsp.readFile(full);
        const text = await extractPdfText(data);
        out.push({
          ...base,
          kind: "pdf",
          mime: "application/pdf",
          ...(previewFromText(text.text) ? { preview: previewFromText(text.text) } : {}),
          ...(text.pages ? { pages: text.pages } : {}),
        });
        continue;
      }
      const preview = await readTextPreview(full, info.size);
      out.push({
        ...base,
        kind: "text",
        ...(preview ? { preview } : {}),
      });
    }
    return out;
  }

  app.post("/api/sessions/:id/chat", async (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    if ([...state.runs.values()].some((r) => r.sessionId === session.id)) {
      return c.json({ error: "ya hay una ejecución en curso" }, 409);
    }
    const workspace = sessionWorkspace(session);

    const body = (await c.req.json().catch(() => ({}))) as {
      text?: string;
      model?: string;
      mode?: Mode;
      attachments?: { name?: string; path?: string }[];
    };
    const text = (body.text ?? "").trim();
    const attachments = await collectAttachments(session.id, body.attachments, workspace);
    if (!text && !attachments.length) return c.json({ error: "mensaje vacío" }, 400);

    const model = body.model || session.model;
    const mode: Mode = body.mode === "plan" ? "plan" : body.mode === "build" ? "build" : session.mode;

    let resolved: ReturnType<typeof resolveModel>;
    try {
      resolved = resolveModel(model, c.get("user")?.id);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const vision = resolved.info.vision === true;
    for (const attachment of attachments) {
      if (attachment.kind === "image" && !vision) {
        return c.json(
          {
            error:
              `El modelo "${resolved.info.label}" no tiene visión: no puede leer imágenes. ` +
              `Elige un modelo marcado como visión en «Mi IA» o quita la imagen.`,
          },
          400,
        );
      }
      if (attachment.kind === "pdf" && !attachment.preview?.trim()) {
        if (!vision) {
          return c.json(
            {
              error:
                `"${attachment.name}" es un PDF escaneado (sin capa de texto). ` +
                `Necesita un modelo con visión para leerlo como imágenes.`,
            },
            400,
          );
        }
        if (!attachment.images?.length) {
          return c.json(
            { error: `No se pudieron renderizar las páginas de "${attachment.name}".` },
            400,
          );
        }
      }
    }

    state.sessions.append(session.id, {
      role: "user",
      text,
      ...(attachments.length ? { attachments } : {}),
    });
    if (session.title === "Nueva sesión") {
      const title = text.slice(0, 60) || attachments.map((a) => a.name).join(", ").slice(0, 60);
      state.sessions.update(session.id, { title, model, mode });
    } else if (model !== session.model || mode !== session.mode) {
      state.sessions.update(session.id, { model, mode });
    }

    const messages = state.sessions.messages(session.id);
    const run = new Run(session.id, messages);
    state.runs.set(run.id, run);
    const base = messages.length;

    const user = c.get("user");
    const privileged = isOwnerOrAdminFor(session, user);
    const scope = scopeForSession(session);
    const actorId = session.actorId ?? session.ownerId ?? user?.id ?? null;
    // En tareas de proyecto, un member no hereda el autoApprove global.
    const autoApprove =
      state.config.autoApprove && (!session.projectId || privileged);
    const claimsGate =
      session.projectId && actorId
        ? {
            acquire: (input: {
              projectId: string;
              sessionId: string;
              actorId: string;
              pathKey: string;
              reason?: string | null;
            }) =>
              state.claims.acquire({
                projectId: input.projectId,
                sessionId: input.sessionId,
                userId: input.actorId,
                ownerKind: session.actorKind ?? "human",
                pathKey: input.pathKey,
                reason: input.reason ?? null,
              }),
          }
        : undefined;

    const helperAvailable =
      state.runtime.helperStatus().state === "ready" &&
      resolved.info.provider !== "helper";
    const tools = helperAvailable
      ? state.tools
      : state.tools.filter((t) => t.name !== "ask_helper");
    const helperNote = helperAvailable
      ? "Hay un ayudante cargado en RAM/CPU. Puedes consultarlo con ask_helper cuando lo consideres útil; " +
        "es solo texto, sin archivos, herramientas ni visión, y la decisión de llamarlo es tuya."
      : undefined;

    const system = buildSystemPrompt({
      workspace,
      mode,
      extra: [state.config.systemExtra, helperNote].filter(Boolean).join("\n\n") || undefined,
    });
    const lane = laneForModel(resolved.info, resolved.provider.id);
    const commands = verificationCommandsFor(workspace);
    const isLocal = lane === "local";
    const useCircuitBreaker = isLocal && commands.length > 0;

    // Modelo frontier configurado para el Circuit Breaker (F5). Si la ref es
    // inválida no bloqueamos el chat normal: se audita y solo fallará si hay
    // que escalar.
    let frontier: ModelTarget | undefined;
    let frontierError: string | undefined;
    const frontierRef = state.config.escalation.model?.trim();
    if (frontierRef) {
      try {
        const f = resolveModel(frontierRef, user?.id);
        const frontierLane = laneForModel(f.info, f.provider.id);
        let provider: Provider = f.provider;
        if (frontierLane !== lane) {
          // El escalado también respeta el semáforo de su carril (p. ej. external).
          provider = {
            id: f.provider.id,
            stream(modelName: string, req: StreamRequest): AsyncIterable<StreamChunk> {
              return (async function* () {
                let lease: QueueLease | undefined;
                try {
                  lease = await state.modelQueue.acquire({
                    lane: frontierLane,
                    signal: req.signal,
                    meta: { runId: run.id, sessionId: session.id, model: frontierRef },
                    onUpdate: (u) =>
                      run.emit({
                        type: "queue",
                        state: u.state,
                        lane: u.lane,
                        position: u.position,
                        active: u.active,
                        limit: u.limit,
                        runId: run.id,
                      }),
                  });
                  yield* f.provider.stream(modelName, req);
                } finally {
                  if (lease) {
                    const released = lease;
                    lease = undefined;
                    released.release();
                    const snap = state.modelQueue.status().lanes[frontierLane];
                    run.emit({
                      type: "queue",
                      state: "left",
                      lane: frontierLane,
                      position: 0,
                      active: snap?.active ?? 0,
                      limit: snap?.limit ?? 1,
                      runId: run.id,
                    });
                  }
                }
              })();
            },
          };
        }
        frontier = {
          provider,
          model: f.model,
          ref: frontierRef,
          label: f.info.label,
        };
      } catch (err) {
        frontierError = (err as Error).message;
      }
    }

    void (async () => {
      const heartbeat = session.projectId
        ? setInterval(() => {
            state.team.renewClaimsForSession(session.id, state.claims.ttlMs);
          }, claimHeartbeatMs)
        : undefined;
      let lease: QueueLease | undefined;
      let queueTouched = false;
      const emitQueue = (
        laneName: string,
        stateName: "queued" | "update" | "started" | "left",
        position: number,
        active: number,
        limit: number,
        message?: string,
      ) => {
        queueTouched = true;
        run.emit({
          type: "queue",
          state: stateName,
          lane: laneName,
          position,
          active,
          limit,
          runId: run.id,
          ...(message ? { message } : {}),
        });
      };
      try {
        lease = await state.modelQueue.acquire({
          lane,
          signal: run.ac.signal,
          meta: {
            runId: run.id,
            sessionId: session.id,
            model,
            label: resolved.info.label,
          },
          onUpdate: (u) =>
            emitQueue(
              u.lane,
              u.state,
              u.position,
              u.active,
              u.limit,
              u.state === "queued"
                ? `En cola (${u.lane}): posición ${u.position}`
                : u.state === "started"
                  ? `Turno concedido (${u.lane})`
                  : undefined,
            ),
        });
        const agentCtx = {
          workspace,
          mode,
          autoApprove,
          signal: run.ac.signal,
          onEvent: (event: AgentEvent) => run.emit(event),
          approve: (req: { approvalId: string }) => run.waitApproval(req.approvalId),
          isOwnerOrAdmin: privileged,
          audit: (action: string, detail: Record<string, unknown>) =>
            state.team.audit({
              projectId: session.projectId ?? null,
              userId: user?.id ?? session.ownerId,
              sessionId: session.id,
              action,
              detail,
            }),
          ...(scope ? { scope } : {}),
          ...(session.projectId ? { projectId: session.projectId } : {}),
          sessionId: session.id,
          ...(actorId ? { actorId } : {}),
          ...(claimsGate ? { claims: claimsGate } : {}),
        };

        if (useCircuitBreaker) {
          if (frontierError) {
            agentCtx.audit("circuit.frontier_config_error", {
              model: frontierRef,
              error: frontierError,
            });
          }
          await runWithCircuitBreaker({
            local: {
              provider: resolved.provider,
              model: resolved.model,
              ref: model,
              label: resolved.info.label,
            },
            ...(frontier ? { frontier } : {}),
            ...(frontierError ? { frontierError } : {}),
            system,
            ...(text ? { microSpec: text } : {}),
            messages,
            tools,
            ctx: agentCtx,
            commands,
            timeoutMs: state.config.verify.timeoutMs,
            phase: "code",
            recordRouting: (ev) => {
              try {
                state.team.recordRoutingEvent({
                  projectId: session.projectId ?? null,
                  sessionId: session.id,
                  userId: user?.id ?? session.ownerId ?? null,
                  taskId: session.projectId ? session.id : null,
                  phase: ev.phase,
                  localAttempts: ev.localAttempts,
                  escalated: ev.escalated,
                  escalationReason: ev.escalationReason,
                  modelUsed: ev.modelUsed,
                  tokensIn: ev.tokensIn,
                  tokensOut: ev.tokensOut,
                });
              } catch (err) {
                agentCtx.audit("circuit.routing_record_error", {
                  error: (err as Error).message,
                });
              }
            },
          });
        } else {
          await runAgent({
            provider: resolved.provider,
            model: resolved.model,
            system,
            messages,
            tools,
            vision,
            ctx: agentCtx,
          });
        }
      } catch (err) {
        if (!run.ac.signal.aborted) {
          run.emit({ type: "error", message: (err as Error).message });
        }
      } finally {
        if (lease) {
          const released = lease;
          lease = undefined;
          released.release();
          const snap = state.modelQueue.status().lanes[released.lane];
          emitQueue(
            released.lane,
            "left",
            0,
            snap?.active ?? 0,
            snap?.limit ?? 1,
          );
        } else if (queueTouched) {
          const snap = state.modelQueue.status().lanes[lane];
          emitQueue(lane, "left", 0, snap?.active ?? 0, snap?.limit ?? 1);
        }
        if (heartbeat) clearInterval(heartbeat);
        if (run.ac.signal.aborted) releaseSessionClaims(session, "run_cancel");
        for (const message of run.messages.slice(base)) {
          state.sessions.append(session.id, message);
        }
        run.close();
        state.runs.delete(run.id);
      }
    })();

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => run.cancel());
      await stream.writeSSE({
        data: JSON.stringify({ type: "run_start", runId: run.id }),
      });
      while (true) {
        const event = await run.next();
        if (!event) break;
        await stream.writeSSE({ data: JSON.stringify(event) });
      }
      await stream.writeSSE({ event: "end", data: "{}" });
    });
  });
}

