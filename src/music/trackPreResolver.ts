import type { AppLogger } from '../utils/logger.js';
import type {
  GatewayPlayer,
  GatewaySearchQuery,
  GatewaySearchResult,
  GatewayTrack,
} from './musicService.js';

export const MIRROR_SOURCE_NAMES = new Set(['spotify', 'applemusic', 'deezer', 'yandexmusic']);
const DEFAULT_PRE_RESOLVE_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_PRE_RESOLVE_CACHE_MAX_ENTRIES = 200;
const DURATION_TOLERANCE_MS = 5_000;

export interface TrackPreResolverDeps {
  search: (
    guildId: string,
    query: GatewaySearchQuery,
    requester: unknown,
  ) => Promise<GatewaySearchResult>;
  logger: AppLogger;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

interface CachedResolution {
  track: GatewayTrack;
  expiresAt: number;
}

interface InFlightEntry {
  cacheKey: string;
  promise: Promise<void>;
}

/**
 * Returns `true` when `track` originates from a mirrored metadata source (e.g. Spotify)
 * and has not yet been pre-resolved to a direct playable stream.
 */
export function isMirroredTrack(track: GatewayTrack | null | undefined): boolean {
  if (!track || track.preResolved) {
    return false;
  }
  const sourceName = (track.info.sourceName ?? '').trim().toLowerCase();
  return MIRROR_SOURCE_NAMES.has(sourceName);
}

/**
 * Selects the best playable candidate track matching `original` (preferring duration within ±5s).
 */
export function selectBestResolvedMatch(
  original: GatewayTrack,
  candidates: readonly GatewayTrack[],
): GatewayTrack | null {
  const eligible = candidates.filter(
    (candidate) =>
      typeof candidate.encoded === 'string' &&
      candidate.encoded.length > 0 &&
      !isMirroredTrack(candidate),
  );

  if (eligible.length === 0) {
    return null;
  }

  const targetDuration = original.info.duration ?? 0;
  if (targetDuration > 0) {
    const durationMatch = eligible.find(
      (candidate) => Math.abs((candidate.info.duration ?? 0) - targetDuration) <= DURATION_TOLERANCE_MS,
    );
    if (durationMatch) {
      return durationMatch;
    }
  }

  return eligible[0];
}

/**
 * Combines the playable `encoded` stream from `resolved` with the original track's display
 * metadata and requester, producing a valid `lavalink-client` track object (with no `resolve` method).
 */
export function mergePreResolvedTrack(
  original: GatewayTrack,
  resolved: GatewayTrack,
): GatewayTrack {
  return {
    encoded: resolved.encoded,
    info: {
      ...resolved.info,
      identifier: original.info.identifier ?? resolved.info.identifier,
      title: original.info.title,
      author: original.info.author ?? resolved.info.author,
      uri: original.info.uri ?? resolved.info.uri,
      artworkUrl: original.info.artworkUrl ?? resolved.info.artworkUrl,
      duration: original.info.duration ?? resolved.info.duration,
      sourceName: original.info.sourceName,
      isrc: original.info.isrc ?? resolved.info.isrc,
    },
    requester: original.requester,
    ...(original.pluginInfo ? { pluginInfo: { ...original.pluginInfo } } : {}),
    ...(original.userData ? { userData: { ...original.userData } } : {}),
    preResolved: true,
  };
}

function buildPreResolveCacheKey(track: GatewayTrack): string {
  const isrc = track.info.isrc?.trim();
  if (isrc) {
    return `isrc:${isrc.toUpperCase()}`;
  }
  const identifier = track.info.identifier?.trim();
  if (identifier) {
    return `id:${identifier}`;
  }
  const title = track.info.title.trim().toLowerCase();
  const author = (track.info.author ?? '').trim().toLowerCase();
  return `meta:${title}::${author}`;
}

function cloneResolvedTrackForCache(track: GatewayTrack): GatewayTrack {
  const cloned: GatewayTrack = {
    encoded: track.encoded,
    info: { ...track.info },
  };
  return cloned;
}

/**
 * Resolves upcoming mirrored queue tracks (e.g. Spotify) to playable YouTube Music tracks
 * in the background while the current track plays, avoiding LavaSrc search delay at transition time.
 */
export class TrackPreResolver {
  private readonly search: TrackPreResolverDeps['search'];
  private readonly logger: AppLogger;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;

  private readonly resolvedCache = new Map<string, CachedResolution>();
  private readonly inFlightByGuild = new Map<string, InFlightEntry>();
  private stopped = false;

  constructor(deps: TrackPreResolverDeps) {
    this.search = deps.search;
    this.logger = deps.logger;
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_PRE_RESOLVE_CACHE_TTL_MS;
    this.maxCacheEntries = deps.maxCacheEntries ?? DEFAULT_PRE_RESOLVE_CACHE_MAX_ENTRIES;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Schedules background resolution for `player.queue.tracks[0]` if it is a mirrored track.
   */
  scheduleNext(guildId: string, getPlayer: () => GatewayPlayer | null): Promise<void> | null {
    if (this.stopped) {
      return null;
    }

    const player = getPlayer();
    const nextTrack = player?.queue.tracks[0];
    if (!player || !nextTrack || !isMirroredTrack(nextTrack)) {
      return null;
    }

    const cacheKey = buildPreResolveCacheKey(nextTrack);
    const existing = this.inFlightByGuild.get(guildId);
    if (existing && existing.cacheKey === cacheKey) {
      return existing.promise;
    }

    const entry: InFlightEntry = {
      cacheKey,
      promise: Promise.resolve(),
    };

    const run = async (): Promise<void> => {
      const startedAt = this.now();
      let cacheHit = false;

      try {
        let match = this.getCachedMatch(cacheKey);
        if (match) {
          cacheHit = true;
        } else {
          match = await this.resolveViaSearch(guildId, nextTrack);
          if (!match) {
            return;
          }
          this.setCachedMatch(cacheKey, match);
        }

        if (this.stopped) {
          return;
        }

        const currentPlayer = getPlayer();
        if (!currentPlayer) {
          return;
        }

        const tracks = currentPlayer.queue.tracks;
        let targetIndex = tracks.indexOf(nextTrack);
        if (targetIndex < 0) {
          targetIndex = tracks.findIndex(
            (candidate) =>
              isMirroredTrack(candidate) && buildPreResolveCacheKey(candidate) === cacheKey,
          );
        }
        if (targetIndex < 0) {
          return;
        }

        const targetTrack = tracks[targetIndex];
        if (!isMirroredTrack(targetTrack)) {
          return;
        }

        const merged = mergePreResolvedTrack(targetTrack, match);
        await currentPlayer.queue.splice(targetIndex, 1, merged);

        this.logger.debug(
          {
            guildId,
            title: nextTrack.info.title,
            cacheHit,
            preResolveMs: Math.max(0, this.now() - startedAt),
          },
          'Próxima faixa espelhada pré-resolvida em background',
        );
      } catch (error) {
        this.logger.debug(
          { err: error, guildId, title: nextTrack.info.title },
          'Pré-resolução em background falhou; mantendo faixa original como fallback',
        );
      } finally {
        if (this.inFlightByGuild.get(guildId) === entry) {
          this.inFlightByGuild.delete(guildId);
        }
      }
    };

    entry.promise = run();
    this.inFlightByGuild.set(guildId, entry);
    return entry.promise;
  }

  /**
   * Evicts any cached pre-resolution entry matching `track`.
   */
  invalidate(track: GatewayTrack | null | undefined): void {
    if (!track) {
      return;
    }
    this.resolvedCache.delete(buildPreResolveCacheKey(track));
  }

  /**
   * Stops background scheduling and clears active in-flight tracking.
   */
  stop(): void {
    this.stopped = true;
    this.inFlightByGuild.clear();
  }

  private async resolveViaSearch(
    guildId: string,
    track: GatewayTrack,
  ): Promise<GatewayTrack | null> {
    const isrc = track.info.isrc?.trim();
    if (isrc) {
      const isrcRes = await this.search(
        guildId,
        { query: `"${isrc}"`, source: 'ytmsearch' },
        track.requester,
      );
      if (isrcRes.loadType !== 'error' && isrcRes.loadType !== 'empty') {
        const matched = selectBestResolvedMatch(track, isrcRes.tracks);
        if (matched) {
          return matched;
        }
      }
    }

    if (this.stopped) {
      return null;
    }

    const textQuery = [track.info.title, track.info.author]
      .map((part) => part?.trim())
      .filter((part): part is string => Boolean(part))
      .join(' ');
    if (!textQuery) {
      return null;
    }

    const textRes = await this.search(
      guildId,
      { query: textQuery, source: 'ytmsearch' },
      track.requester,
    );
    if (textRes.loadType === 'error' || textRes.loadType === 'empty') {
      return null;
    }

    return selectBestResolvedMatch(track, textRes.tracks);
  }

  private getCachedMatch(cacheKey: string): GatewayTrack | null {
    if (this.cacheTtlMs <= 0 || this.maxCacheEntries <= 0) {
      return null;
    }
    const entry = this.resolvedCache.get(cacheKey);
    if (!entry) {
      return null;
    }
    if (this.now() >= entry.expiresAt) {
      this.resolvedCache.delete(cacheKey);
      return null;
    }
    this.resolvedCache.delete(cacheKey);
    this.resolvedCache.set(cacheKey, entry);
    return entry.track;
  }

  private setCachedMatch(cacheKey: string, match: GatewayTrack): void {
    if (this.cacheTtlMs <= 0 || this.maxCacheEntries <= 0) {
      return;
    }
    if (this.resolvedCache.has(cacheKey)) {
      this.resolvedCache.delete(cacheKey);
    } else if (this.resolvedCache.size >= this.maxCacheEntries) {
      const oldestKey = this.resolvedCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.resolvedCache.delete(oldestKey);
      }
    }
    this.resolvedCache.set(cacheKey, {
      track: cloneResolvedTrackForCache(match),
      expiresAt: this.now() + this.cacheTtlMs,
    });
  }
}
