import type { GatewaySearchQuery, GatewaySearchResult, GatewayTrack } from './musicService.js';

export const DEFAULT_SEARCH_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_SEARCH_CACHE_MAX_ENTRIES = 100;
export const DEFAULT_SEARCH_CACHE_MAX_PLAYLIST_TRACKS = 200;

export interface SearchCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxPlaylistTracks?: number;
  now?: () => number;
}

interface SearchCacheEntry {
  result: GatewaySearchResult;
  expiresAt: number;
}

/**
 * Builds a cache key for a search query.
 * Text searches normalize whitespace and case; URLs/URIs preserve exact case
 * because YouTube and Spotify identifiers are case-sensitive.
 */
export function buildSearchCacheKey(searchQuery: GatewaySearchQuery): string {
  const trimmed = searchQuery.query.trim();
  if (searchQuery.source) {
    return `${searchQuery.source}::${trimmed.replace(/\s+/g, ' ').toLowerCase()}`;
  }
  return `url::${trimmed}`;
}

function stripUserDataRequester(
  userData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!userData) {
    return undefined;
  }
  const rest: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(userData)) {
    if (key === 'requester') {
      continue;
    }
    rest[key] = value;
    hasKeys = true;
  }
  return hasKeys ? rest : undefined;
}

function cloneTrackForStorage(track: GatewayTrack): GatewayTrack {
  const cleanedUserData = stripUserDataRequester(track.userData);
  const cloned: GatewayTrack = {
    ...track,
    info: { ...track.info },
  };
  delete cloned.requester;
  if (cleanedUserData) {
    cloned.userData = cleanedUserData;
  } else {
    delete cloned.userData;
  }
  return cloned;
}

function cloneTrackWithRequester(track: GatewayTrack, requester: unknown): GatewayTrack {
  const cleanedUserData = stripUserDataRequester(track.userData);
  const cloned: GatewayTrack = {
    ...track,
    info: { ...track.info },
    requester,
  };
  if (cleanedUserData) {
    cloned.userData = cleanedUserData;
  } else {
    delete cloned.userData;
  }
  return cloned;
}

function normalizeUriForCompare(uri: string | null | undefined): string | null {
  const trimmed = uri?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

/**
 * Short-TTL LRU cache for Lavalink track/playlist searches.
 */
export class SearchCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxPlaylistTracks: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, SearchCacheEntry>();

  constructor(options: SearchCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SEARCH_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_SEARCH_CACHE_MAX_ENTRIES;
    this.maxPlaylistTracks = options.maxPlaylistTracks ?? DEFAULT_SEARCH_CACHE_MAX_PLAYLIST_TRACKS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Returns a cloned search result with the caller's `requester` applied, or `null` on miss/expiry.
   */
  get(searchQuery: GatewaySearchQuery, requester: unknown): GatewaySearchResult | null {
    if (this.ttlMs <= 0 || this.maxEntries <= 0) {
      return null;
    }

    const key = buildSearchCacheKey(searchQuery);
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }

    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }

    // Refresh LRU recency by moving key to the end of Map insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);

    return {
      loadType: entry.result.loadType,
      tracks: entry.result.tracks.map((track) => cloneTrackWithRequester(track, requester)),
      playlist: entry.result.playlist ? { ...entry.result.playlist } : null,
      exception: entry.result.exception ? { ...entry.result.exception } : null,
    };
  }

  /**
   * Caches valid non-empty search results (skipping errors, empties, and oversized playlists).
   */
  set(searchQuery: GatewaySearchQuery, result: GatewaySearchResult): void {
    if (this.ttlMs <= 0 || this.maxEntries <= 0) {
      return;
    }
    if (result.loadType === 'error' || result.loadType === 'empty' || result.tracks.length === 0) {
      return;
    }
    if (result.loadType === 'playlist' && result.tracks.length > this.maxPlaylistTracks) {
      return;
    }

    const key = buildSearchCacheKey(searchQuery);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      result: {
        loadType: result.loadType,
        tracks: result.tracks.map(cloneTrackForStorage),
        playlist: result.playlist ? { ...result.playlist } : null,
        exception: result.exception ? { ...result.exception } : null,
      },
      expiresAt: this.now() + this.ttlMs,
    });
  }

  /**
   * Evicts cached entries containing a track matching `identifier` or `uri` (e.g. after playback failure).
   */
  invalidateTrack(identifier?: string | null, uri?: string | null): number {
    const id = identifier?.trim() || null;
    const normalizedUri = normalizeUriForCompare(uri);
    if (!id && !normalizedUri) {
      return 0;
    }

    let evicted = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      const matched = entry.result.tracks.some((track) => {
        const trackId = track.info.identifier?.trim() || null;
        if (id && trackId && trackId === id) {
          return true;
        }
        const trackUri = normalizeUriForCompare(track.info.uri);
        if (normalizedUri && trackUri && trackUri === normalizedUri) {
          return true;
        }
        return false;
      });
      if (matched) {
        this.entries.delete(key);
        evicted += 1;
      }
    }

    return evicted;
  }

  clear(): void {
    this.entries.clear();
  }
}
