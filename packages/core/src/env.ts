/**
 * Credenciales que nunca deben llegar al entorno de un agente, de un check de
 * merge ni de un `git push` (este último recibe el token solo por su cabecera
 * de configuración puntual, no por variables de entorno heredadas).
 *
 * Cubre tokens de GitHub/NPM, claves de proveedores de IA (OPENAI_API_KEY,
 * ANTHROPIC_API_KEY, OPENROUTER_API_KEY, GEMINI_API_KEY, ...), credenciales de
 * nube (AWS_*, AZURE_*, GOOGLE_APPLICATION_CREDENTIALS), secretos de sesión
 * (JWT_SECRET, SESSION_SECRET) y cualquier variable cuyo nombre termine en
 * TOKEN, SECRET, PASSWORD, API_KEY, ACCESS_KEY, PRIVATE_KEY, CREDENTIALS, AUTH,
 * PAT o KEY. Se compara por nombre, nunca por valor, para no romper rutas o
 * configuración no sensible del sistema.
 */
const CREDENTIAL_ENV =
  /^(?:(?:[A-Z0-9]+_)*(?:API_?KEY|ACCESS_KEY(?:_ID)?|SECRET(?:_ACCESS_KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|AUTH(?:_TOKEN)?|PAT|KEY))$/i;

/** Nombres exactos que suelen llevar usuario/contraseña en la propia URL. */
const CREDENTIAL_ENV_EXACT = new Set([
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "REDIS_URL",
  "MONGO_URI",
  "MONGODB_URI",
  "SENTRY_DSN",
  "DOCKER_AUTH_CONFIG",
]);

/** `npm_config_//registry...:_authToken` (nombre con caracteres no alfanuméricos). */
const NPM_AUTH_TOKEN_ENV = /_auth_?token$/i;

/** Indica si una variable de entorno transporta una credencial. */
export function isCredentialEnvKey(key: string): boolean {
  return (
    CREDENTIAL_ENV.test(key) ||
    CREDENTIAL_ENV_EXACT.has(key.toUpperCase()) ||
    NPM_AUTH_TOKEN_ENV.test(key)
  );
}

/** Copia el entorno quitando credenciales (F4: `run_bash` sin secretos). */
export function withoutCredentials(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const key of Object.keys(env)) {
    if (isCredentialEnvKey(key)) delete env[key];
  }
  return env;
}
