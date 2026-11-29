import { z } from 'zod';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

export interface LavalinkNodeConfig {
  id: string;
  host: string;
  port: number;
  password: string;
  secure: boolean;
}

export interface EnvConfig {
  DISCORD_TOKEN: string;
  DISCORD_CLIENT_ID: string;
  DEV_GUILD_ID?: string;
  LAVALINK_HOST: string;
  LAVALINK_PORT: number;
  LAVALINK_PASSWORD: string;
  LAVALINK_SECURE: boolean;
  LAVALINK_FALLBACK_NODES?: string;
  lavalinkNodes?: LavalinkNodeConfig[];
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  SPOTIFY_SP_DC?: string;
  DATABASE_PATH: string;
  MAX_QUEUE_SIZE: number;
  LOG_LEVEL: LogLevel;
  spotifyEnabled: boolean;
}

function emptyToUndefined(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

const requiredString = z.string().trim().min(1);
const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const envBoolean = z.preprocess((value) => {
  const normalized = emptyToUndefined(value);
  if (normalized === undefined) {
    return undefined;
  }
  if (typeof normalized === 'boolean') {
    return normalized;
  }
  if (typeof normalized === 'string') {
    const lower = normalized.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return normalized;
}, z.boolean().default(false));

const positiveIntWithDefault = (defaultValue: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(defaultValue));

interface RawFallbackCandidate {
  id?: string;
  host: string;
  port: number;
  password: string;
  secure: boolean;
}

function endpointKey(node: Pick<LavalinkNodeConfig, 'host' | 'port' | 'secure'>): string {
  return `${node.host.toLowerCase()}:${node.port}:${node.secure}`;
}

function parseJsonFallbackCandidates(raw: string): RawFallbackCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('JSON inválido em LAVALINK_FALLBACK_NODES.');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('LAVALINK_FALLBACK_NODES em JSON deve ser um array.');
  }

  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES deve ser um objeto.`);
    }

    const record = item as Record<string, unknown>;
    const host = typeof record.host === 'string' ? record.host.trim() : '';
    if (!host) {
      throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES sem host válido.`);
    }

    const password = typeof record.password === 'string' ? record.password.trim() : '';
    if (!password) {
      throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES sem password válido.`);
    }

    let explicitSecure: boolean | undefined;
    if (record.secure !== undefined) {
      if (typeof record.secure !== 'boolean') {
        throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui campo secure inválido.`);
      }
      explicitSecure = record.secure;
    }

    let port: number;
    if (record.port === undefined) {
      port = explicitSecure === true ? 443 : 2333;
    } else if (
      typeof record.port === 'number' &&
      Number.isInteger(record.port) &&
      record.port >= 1 &&
      record.port <= 65535
    ) {
      port = record.port;
    } else {
      throw new Error(
        `Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui porta inválida (esperado 1..65535).`,
      );
    }

    let id: string | undefined;
    if (record.id !== undefined) {
      if (typeof record.id !== 'string') {
        throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui id inválido.`);
      }
      const trimmedId = record.id.trim();
      if (trimmedId) {
        id = trimmedId;
      }
    }

    return {
      ...(id ? { id } : {}),
      host,
      port,
      password,
      secure: explicitSecure ?? port === 443,
    };
  });
}

function parseDelimitedFallbackCandidates(raw: string): RawFallbackCandidate[] {
  const entries = raw
    .split(/[;\r\n]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return entries.map((entry, index) => {
    const parts = entry.split('|').map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) {
      throw new Error(
        `Entrada #${index + 1} de LAVALINK_FALLBACK_NODES deve usar o formato host|port|password[|secure].`,
      );
    }

    const [host, portStr, password, secureStr] = parts;
    if (!host) {
      throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES sem host válido.`);
    }

    if (!/^\d+$/.test(portStr)) {
      throw new Error(
        `Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui porta inválida (esperado 1..65535).`,
      );
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui porta inválida (esperado 1..65535).`,
      );
    }

    if (!password) {
      throw new Error(`Entrada #${index + 1} de LAVALINK_FALLBACK_NODES sem password válido.`);
    }

    let secure: boolean;
    if (secureStr !== undefined) {
      const lower = secureStr.toLowerCase();
      if (lower === 'true') {
        secure = true;
      } else if (lower === 'false') {
        secure = false;
      } else {
        throw new Error(
          `Entrada #${index + 1} de LAVALINK_FALLBACK_NODES possui valor secure inválido (use true ou false).`,
        );
      }
    } else {
      secure = port === 443;
    }

    return { host, port, password, secure };
  });
}

/**
 * Parses `LAVALINK_FALLBACK_NODES` (JSON array or `;`/newline-separated `host|port|password[|secure]`),
 * deduplicating against `primary` and guaranteeing unique node IDs without exposing passwords in errors.
 */
export function parseFallbackLavalinkNodes(
  raw: string | undefined,
  primary: LavalinkNodeConfig,
): LavalinkNodeConfig[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return [];
  }

  const candidates = trimmed.startsWith('[')
    ? parseJsonFallbackCandidates(trimmed)
    : parseDelimitedFallbackCandidates(trimmed);

  const seenEndpoints = new Set<string>([endpointKey(primary)]);
  const usedIds = new Set<string>([primary.id]);
  const result: LavalinkNodeConfig[] = [];
  let fallbackSeq = 1;

  for (const candidate of candidates) {
    const key = endpointKey(candidate);
    if (seenEndpoints.has(key)) {
      continue;
    }
    seenEndpoints.add(key);

    let id = candidate.id && !usedIds.has(candidate.id) ? candidate.id : '';
    if (!id) {
      while (usedIds.has(`fallback-${fallbackSeq}`)) {
        fallbackSeq += 1;
      }
      id = `fallback-${fallbackSeq}`;
      fallbackSeq += 1;
    }
    usedIds.add(id);

    result.push({
      id,
      host: candidate.host,
      port: candidate.port,
      password: candidate.password,
      secure: candidate.secure,
    });
  }

  return result;
}

const envSchema = z
  .object({
    DISCORD_TOKEN: requiredString,
    DISCORD_CLIENT_ID: requiredString,
    DEV_GUILD_ID: optionalString,
    LAVALINK_HOST: requiredString,
    LAVALINK_PORT: positiveIntWithDefault(2333),
    LAVALINK_PASSWORD: requiredString,
    LAVALINK_SECURE: envBoolean,
    LAVALINK_FALLBACK_NODES: optionalString,
    SPOTIFY_CLIENT_ID: optionalString,
    SPOTIFY_CLIENT_SECRET: optionalString,
    SPOTIFY_SP_DC: optionalString,
    DATABASE_PATH: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default('./data/bot.sqlite'),
    ),
    MAX_QUEUE_SIZE: positiveIntWithDefault(500),
    LOG_LEVEL: z.preprocess(
      emptyToUndefined,
      z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    ),
  })
  .superRefine((data, ctx) => {
    if (!data.LAVALINK_FALLBACK_NODES) {
      return;
    }
    const primary: LavalinkNodeConfig = {
      id: 'main',
      host: data.LAVALINK_HOST,
      port: data.LAVALINK_PORT,
      password: data.LAVALINK_PASSWORD,
      secure: data.LAVALINK_SECURE,
    };
    try {
      parseFallbackLavalinkNodes(data.LAVALINK_FALLBACK_NODES, primary);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['LAVALINK_FALLBACK_NODES'],
        message: error instanceof Error ? error.message : 'Configuração inválida de nós fallback.',
      });
    }
  });

/**
 * Validates and normalizes process environment variables into a typed configuration object.
 */
export function loadEnv(rawEnv: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.parse(rawEnv);
  const primaryNode: LavalinkNodeConfig = {
    id: 'main',
    host: parsed.LAVALINK_HOST,
    port: parsed.LAVALINK_PORT,
    password: parsed.LAVALINK_PASSWORD,
    secure: parsed.LAVALINK_SECURE,
  };
  const fallbackNodes = parseFallbackLavalinkNodes(parsed.LAVALINK_FALLBACK_NODES, primaryNode);
  return {
    ...parsed,
    lavalinkNodes: [primaryNode, ...fallbackNodes],
    spotifyEnabled: Boolean(parsed.SPOTIFY_CLIENT_ID && parsed.SPOTIFY_CLIENT_SECRET),
  };
}
