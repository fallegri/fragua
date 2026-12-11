# fragua — Colaboración en LAN con IA propia (BYO AI)

Especificación del modo **equipo en red local**. Un servidor principal orquesta
proyecto, código, git y base de datos; cada usuario aporta **su propia IA**
(local o comercial) mediante un *companion* opcional, y puede consumir la IA del
servidor cuando lo necesite.

> Estado: **F1 implementada** (servidor LAN + auth + proyectos/miembros).
> Ver [TEAM-LAN-F1.md](./TEAM-LAN-F1.md). Las fases F2–F6 siguen en diseño.
> Relacionado: [PLAN.md](./PLAN.md).

---

## 1. Objetivo

- Varios **usuarios humanos** colaboran en un mismo proyecto (front, back, QA,
  docs, seguridad…), cada uno con su propio asistente de IA.
- El **código** vive en el servidor principal (worktrees + repo canónico); el
  navegador nunca toca el disco del usuario.
- Cada usuario puede usar:
  - **su IA local** (llama.cpp en su PC, vía companion),
  - **su IA comercial** (OpenAI/Anthropic con su key, sin que la key salga de su PC),
  - **la IA del servidor** (modelo compartido en la GPU del servidor).
- Todo funciona **en LAN**, sin Vercel, sin exponer puertos a internet.

---

## 2. Topología

```
   Navegador ──HTTP/WS──▶ SERVIDOR PRINCIPAL (0.0.0.0:3000)
                          ├─ auth + proyectos + RBAC
                          ├─ DB (SQLite o Postgres)
                          ├─ bare repo + worktrees por usuario
                          ├─ motor del agente (runAgent + tools)
                          └─ llama-server propio  ──▶ IA del servidor
                                 │
                                 │  HTTP /v1  (LAN)
                     ┌───────────┴───────────┐
                     ▼                       ▼
              Companion Ana            Companion Luis
              (llama.cpp / API)        (llama.cpp / API)
```

**Principio rector:** «proveedor» = *endpoint OpenAI-compatible*. El agente no
sabe dónde infiere. Cambiar de IA es cambiar `baseURL` + `token`.

### Qué NO cambia

- `runAgent()`, `createTools()`, `Session`, `Run`/SSE y `OpenAIProvider`
  se reutilizan **tal cual**.
- El motor del agente y las herramientas corren en el **servidor** (sobre
  worktrees del servidor). El companion solo aporta **inferencia**.
- Las aprobaciones y el *path jail* siguen igual.

---

## 3. Modelo de datos

Compatible con SQLite (`node:sqlite`) para MVP y Postgres para escala. Tipos
indicados para Postgres; en SQLite usar `TEXT`/`INTEGER`.

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  owner_id       TEXT NOT NULL REFERENCES users(id),
  repo_url       TEXT,                 -- GitHub opcional (mirror)
  default_branch TEXT NOT NULL DEFAULT 'main',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- role: owner | admin | member
CREATE TABLE members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  title      TEXT NOT NULL,
  model_ref  TEXT NOT NULL,            -- user/<m> | server/<m> | cloud/<m>
  mode       TEXT NOT NULL,            -- plan | build
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  seq        INTEGER NOT NULL,
  payload    TEXT NOT NULL,            -- ChatMessage serializado
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);

-- Merge interno (el bare repo es local, no hay PR de GitHub)
CREATE TABLE merge_requests (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id),
  author_id     TEXT NOT NULL REFERENCES users(id),
  source_branch TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  status        TEXT NOT NULL,         -- open | merged | closed
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

**Companions** no necesitan tabla persistente: se mantienen en memoria (registro
de conexiones WSS) y, opcionalmente, se cachean en una tabla para historial.

> **BD:** por defecto **SQLite** en el servidor (cero fricción, ya en uso). Subir a
> **Postgres local en Docker** cuando haya varios usuarios/concurrencia real.
> **Neon** queda como *backup/mirror* opcional: no como BD primaria, porque
> contradice «todo local» y añade latencia WAN.

---

## 4. Catálogo y resolución de modelos

### 4.1 Referencias de modelo

| Ref | Infiere en | Key / coste |
|---|---|---|
| `user/<modelId>` | Companion del **dueño de la sesión** | Del usuario |
| `server/<modelId>` | `llama-server` del servidor | Del proyecto |
| `cloud/<provider>/<model>` | Companion (preferido) o servidor | Del usuario |

### 4.2 Catálogo por usuario/sesión

El servidor arma la lista según:
- companions **online** del usuario (`user/*`),
- modelos del `llama-server` del servidor (`server/*`),
- modelos cloud configurados por el usuario (`cloud/*`).

`GET /api/projects/:id/models` devuelve el catálogo con disponibilidad y
metadatos (`context`, `quant`, `sizeBytes`, `online`).

### 4.3 Regla de resolución (pseudocódigo)

```ts
async function resolveProvider(modelRef, sessionUser, project) {
  const [kind, ...rest] = modelRef.split("/");

  if (kind === "user") {
    const companion = companions.get(sessionUser.id);       // conexión WSS viva
    if (companion && companion.models.has(rest.join("/"))) {
      return { baseURL: `http://${companion.host}:${companion.port}/v1`,
               apiKey: companion.token };
    }
    return fallback(sessionUser, project, rest.join("/"));   // ver 4.4
  }

  if (kind === "server") {
    await serverQueue.acquire(project.id);                   // ver §7
    return { baseURL: "http://127.0.0.1:8123/v1", apiKey: "server" };
  }

  if (kind === "cloud") {
    const companion = companions.get(sessionUser.id);
    if (companion?.supportsCloud) return { baseURL: companion.cloudProxyURL,
                                           apiKey: companion.token };
    if (project.allowServerCloudKey) return { baseURL: CLOUD_URL, apiKey: SERVER_KEY };
    throw new NoProviderError("Cloud no disponible para este usuario.");
  }

  throw new NoProviderError(`Ref inválida: ${modelRef}`);
}

async function fallback(user, project, modelId) {
  if (serverHas(modelId)) return { baseURL: SERVER_V1, apiKey: "server", fellBack: true };
  throw new NoProviderError("Tu IA está offline y el servidor no tiene ese modelo.");
}
```

### 4.4 Política de fallback (configurable)

Orden por defecto: **`user/*` → `server/*` → error claro**.

- Manual por mensaje/sesión: el usuario elige «Mi IA» / «Servidor».
- Automático si el companion no responde (laptop dormida/apagada).
- Por tarea: el usuario o un «lead» manda tareas pesadas al modelo del servidor.
- Cuando hay fallback, el timeline lo indica con una etiqueta visible.

---

## 5. Contrato del companion

El companion es una app pequeña por usuario. Hace dos cosas:

1. **Anuncia su presencia** al servidor por **WSS saliente** (no requiere abrir
   puerto de entrada para el anuncio).
2. **Sirve inferencia** por **HTTP `/v1` OpenAI-compatible** en la LAN.

### 5.1 Endpoints HTTP (LAN)

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/v1/models` | Lista de modelos disponibles (local + cloud que ofrezca) |
| `POST` | `/v1/chat/completions` | Inferencia con streaming SSE y tool calling |
| `GET` | `/health` | Liveness + versión |

- Auth: cabecera `Authorization: Bearer <pairing-token>`.
- El servidor llama a este endpoint directamente en LAN.
- **Nota firewall:** en Windows, el usuario debe permitir la entrada al puerto
  del companion (o usar el «modo túnel» de §5.4).

### 5.2 Handshake WSS

`wss://<servidor>/api/companion/ws` con `?token=<pairing-token>` o header.

```jsonc
// companion → servidor
{ "type": "hello",
  "version": "1.0.0",
  "name": "PC-Ana",
  "host": "192.168.1.24",
  "port": 8124,
  "models": [
    { "id": "qwen2.5-coder-7b", "context": 16384, "quant": "Q4_K_M", "sizeBytes": 4683074336 }
  ],
  "supportsCloud": true }

// servidor → companion
{ "type": "hello_ack",
  "userId": "usr_123",
  "projects": ["prj_1"],
  "serverModel": { "ref": "server/qwen2.5-coder-7b", "online": true } }
```

### 5.3 Mensajes periódicos

```jsonc
// cada 15s
{ "type": "heartbeat", "load": 0.2, "activeRequests": 1 }

// cuando cambian los modelos
{ "type": "models_update", "models": [ /* ... */ ] }

// el servidor puede pedir estado
{ "type": "ping" }  // companion → { "type": "pong" }
```

Al desconectarse el WSS, el servidor marca el companion `offline` y activa el
fallback de §4.4.

### 5.4 Modo túnel (opcional, cero puertos de entrada)

Si el usuario no puede/ quiere abrir puerto, la inferencia puede multiplexarse
por el mismo WebSocket (petición/respuesta con streaming). Es más complejo
(multiplexar SSE sobre WS) pero evita reglas de firewall. Se implementa **después**
del modo HTTP directo, que es el recomendado para LAN de confianza.

---

## 6. Seguridad y permisos

| Área | Regla |
|---|---|
| Alcance de red | Solo LAN. **No** port-forward a internet sin TLS + auth. |
| Auth de usuarios | Contraseña con hash (argon2/bcrypt) + sesión cookie `httpOnly` (o JWT). |
| RBAC | `owner` (todo), `admin` (invitar/gestionar, merge), `member` (trabajar). |
| Token de companion | Secreto largo por usuario, generado en el pareado. Rotable. |
| IA del servidor | Detrás de auth + RBAC + cola; nunca exponer `llama-server` crudo. |
| Keys comerciales | Viven en el companion del usuario, no en el servidor. |
| Path jail | Las tools solo operan dentro del worktree del proyecto. |
| Aprobaciones | Sin cambios: acciones mutantes en `build` requieren aprobación. |
| Contexto seguro | `http://192.168.x.x` no es secure-context; opcional `mkcert` + HTTPS local. |

---

## 7. Concurrencia y GPU

- El `llama-server` del servidor tiene una GPU compartida. `n_slots` permite
  varias secuencias, pero comparten KV-cache y VRAM.
- **Cola FIFO** para `server/*`: límite `N` concurrente (p. ej. `N = n_slots`),
  con *fair-share* opcional por proyecto.
- El companion anuncia `activeRequests`; el servidor no debe exceder la
  capacidad anunciada.
- En 7B Q4 + 16k ctx sobre 8 GB, el margen es estrecho → `N` conservador (1–2).

---

## 8. Git y sincronización

- **Canónico:** bare repo en el servidor `repos/<project>.git`.
- **Trabajo:** un worktree por usuario `worktrees/<project>/<user>` en rama
  `user/<user>/<slug>`.
- **Integración:** *merge request* interno (tabla `merge_requests`); `admin`/`owner`
  revisa el diff y hace merge a `default_branch`.
- **Checkpoint:** el servidor hace `commit` en la rama del usuario tras cada run
  exitoso (o cada N minutos si hay cambios).
- **GitHub (opcional):** mirror push del bare repo cuando haya internet; y
  `pull` de cambios externos. **Nunca** push directo a `main` desde cada usuario.

```
repos/<project>.git            ← canónico (bare)
worktrees/<project>/ana        ← branch user/ana/auth
worktrees/<project>/luis       ← branch user/luis/ui
         │
         └── merge request → main → (mirror opcional) GitHub
```

---

## 9. API del servidor (superficie mínima)

| Método | Ruta | Uso |
|---|---|---|
| POST | `/api/auth/login` · `/logout` | Sesión |
| GET | `/api/me` | Usuario actual |
| GET/POST | `/api/projects` | Listar/crear |
| GET | `/api/projects/:id` | Detalle + miembros |
| POST/DELETE | `/api/projects/:id/members` | Gestionar miembros (admin) |
| GET | `/api/projects/:id/models` | Catálogo con disponibilidad |
| POST | `/api/companions/pair` | Generar token de pareado |
| WS | `/api/companion/ws` | Handshake companion |
| GET | `/api/projects/:id/git/status` | Estado del repo |
| POST | `/api/projects/:id/merge-requests` | Abrir MR |
| POST | `/api/merge-requests/:id/merge` | Merge (admin/owner) |
| POST | `/api/sessions/:id/chat` | Chat (existente), resuelve modelo §4 |

---

## 10. Configuración del servidor

```jsonc
{
  "host": "0.0.0.0",
  "port": 3000,
  "db": "sqlite",                   // "sqlite" | "postgres"
  "postgresUrl": null,              // si db = postgres
  "reposDir": "./data/repos",
  "worktreesDir": "./data/worktrees",
  "serverModel": { "baseURL": "http://127.0.0.1:8123/v1", "concurrency": 1 },
  "fallback": { "userToServer": true },
  "allowServerCloudKey": false
}
```

---

## 11. Fases

| Fase | Entrega | Aceptación |
|---|---|---|
| **F1** | Servidor LAN + auth + `projects/members` | Dos usuarios entran desde la LAN, ven el mismo proyecto |
| **F2** | Bare repo + worktree por usuario + merge request | Cada uno trabaja en su rama; merge controlado por admin |
| **F3** | Catálogo de modelos + `server/*` con cola | Todos usan la IA del servidor con concurrencia protegida |
| **F4** | Companion (HTTP `/v1` + handshake WSS) + `user/*` | Un usuario usa su llama.cpp local sin tocar el servidor |
| **F5** | Fallback `user → server` + `cloud/*` vía companion | IA offline cae al servidor con aviso en el timeline |
| **F6** | Presencia / estado en vivo por WS | Se ve quién está online y qué modelo usa |

---

## 12. Decisiones abiertas

1. **SQLite vs Postgres** para F1 (recomendado: SQLite; migrar en F3 si hay carga).
2. **Túnel WSS vs HTTP LAN** para inferencia (recomendado: HTTP LAN primero).
3. ¿`cloud/*` siempre vía companion, o permitir key de servidor? (privacidad vs
   simplicidad).
4. ¿Checkpoint git por run o por intervalo? (recomendado: por run + intervalo).
5. TLS local (`mkcert`) desde F1 o al final.
```
