import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** Mapa de interfaces como el que devuelve `os.networkInterfaces()` (inyectable en tests). */
export type InterfaceMap = Record<string, NetworkInterfaceInfo[] | undefined>;

const VIRTUAL_IFACE =
  /(docker|veth|^br-|virbr|vmnet|vbox|virtualbox|hyper-v|vethernet|wsl|tailscale|zerotier|loopback|utun)/i;

const DISABLED_VALUE = /^(0|off|false|no|none|disable|disabled)$/i;

function isIPv4(ip: string): boolean {
  const parts = ip.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false;
      const n = Number(part);
      return n >= 0 && n <= 255;
    })
  );
}

/** IPv4 utilizable para publicar en LAN (no loopback, 0.0.0.0 ni APIPA). */
function isUsableLanIPv4(ip: string): boolean {
  return (
    isIPv4(ip) &&
    !ip.startsWith("127.") &&
    !ip.startsWith("0.") &&
    !ip.startsWith("169.254.")
  );
}

/** ¿Es una IPv4 privada RFC 1918 (la típica de una LAN doméstica/oficina)? */
export function isPrivateIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function familyIsIPv4(family: string | number): boolean {
  return family === "IPv4" || family === 4;
}

interface Candidate {
  address: string;
  score: number;
}

function candidates(ifaces: InterfaceMap): Candidate[] {
  const list: Candidate[] = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const net of entries ?? []) {
      if (net.internal) continue;
      if (!familyIsIPv4(net.family)) continue;
      const address = net.address;
      if (!isUsableLanIPv4(address)) continue;
      let score = isPrivateIPv4(address) ? 100 : 10;
      if (VIRTUAL_IFACE.test(name)) score -= 150;
      list.push({ address, score });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

/**
 * IPv4 de LAN más probable para publicar endpoints a otros equipos.
 * No lanza `ipconfig`/`ifconfig`: usa `os.networkInterfaces()` (multiplataforma).
 * Prioriza IPv4 privadas en interfaces físicas y evita adaptadores virtuales.
 */
export function pickLanAddress(ifaces: InterfaceMap = networkInterfaces()): string | undefined {
  return candidates(ifaces)[0]?.address;
}

/** Todas las IPv4 no internas en orden de preferencia (sin duplicados). */
export function listLanAddresses(ifaces: InterfaceMap = networkInterfaces()): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates(ifaces)) {
    if (seen.has(item.address)) continue;
    seen.add(item.address);
    out.push(item.address);
  }
  return out;
}

/** `FRAGUA_LAN_IP=off` (o 0/false/no/none) desactiva la publicación LAN. */
export function lanPublishingDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.FRAGUA_LAN_IP ?? env.CODEAI_LAN_IP ?? "").trim();
  return DISABLED_VALUE.test(raw);
}

/**
 * IP de LAN a publicar, resuelta en este orden:
 * 1. `lanIp` explícito (`null` desactiva la publicación LAN).
 * 2. `FRAGUA_LAN_IP` / `CODEAI_LAN_IP` con una IPv4 utilizable.
 * 3. Detección automática con `os.networkInterfaces()`.
 * Devuelve `undefined` si no hay IP de LAN o está desactivada (solo loopback).
 */
export function resolveLanIP(
  lanIp?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (lanIp === null) return undefined;
  if (lanIp !== undefined) return isUsableLanIPv4(lanIp.trim()) ? lanIp.trim() : undefined;
  if (lanPublishingDisabled(env)) return undefined;
  const raw = (env.FRAGUA_LAN_IP ?? env.CODEAI_LAN_IP ?? "").trim();
  if (raw && isUsableLanIPv4(raw)) return raw;
  return pickLanAddress();
}

/** IP de LAN detectada automáticamente (respeta `FRAGUA_LAN_IP`). */
export function detectLanAddress(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveLanIP(undefined, env);
}

/**
 * Endpoint de `llama-server` para un puerto y una IP de LAN resuelta:
 * escucha en `0.0.0.0` y publica `http://<ip>:<puerto>/v1`, mientras el propio
 * servidor usa `localURL` por loopback. Sin IP de LAN queda solo loopback.
 */
export function endpointForPort(
  port: number,
  lanIp?: string,
): { host: string; baseURL: string; localURL: string } {
  const localURL = `http://127.0.0.1:${port}/v1`;
  if (!lanIp) return { host: "127.0.0.1", baseURL: localURL, localURL };
  return {
    host: "0.0.0.0",
    baseURL: `http://${lanIp}:${port}/v1`,
    localURL,
  };
}

/** `true` si la URL apunta a loopback (no accesible desde otros equipos). */
export function isLoopbackURL(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
}
