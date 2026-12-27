/**
 * Credenciales que nunca deben llegar al entorno de un agente, de un check de
 * merge ni de un `git push` (este último recibe el token solo por su cabecera
 * de configuración puntual, no por variables de entorno heredadas).
 */
const CREDENTIAL_ENV =
  /^(GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|NPM_TOKEN|FRAGUA_GITHUB_TOKEN|CODEAI_GITHUB_TOKEN|FRAGUA_NPM_TOKEN|CODEAI_NPM_TOKEN)$/i;

/** Copia el entorno quitando credenciales (F2.5: `run_bash` sin secretos). */
export function withoutCredentials(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const key of Object.keys(env)) {
    if (CREDENTIAL_ENV.test(key)) delete env[key];
  }
  return env;
}
