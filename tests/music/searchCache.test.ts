import test from 'node:test';
import assert from 'node:assert/strict';
import { SearchCache, buildSearchCacheKey } from '../../src/music/searchCache.ts';
import type { GatewaySearchResult, GatewayTrack } from '../../src/music/musicService.ts';

function makeTrack(id: string, title = `Track ${id}`, userDataRequester?: unknown): GatewayTrack {
  return {
    encoded: `enc-${id}`,
    info: {
      identifier: id,
      title,
      author: `Artist ${id}`,
      duration: 180_000,
      uri: `https://www.youtube.com/watch?v=${id}`,
      artworkUrl: `https://img.example.com/${id}.jpg`,
      isStream: false,
      sourceName: 'youtube',
    },
    requester: { id: 'original-user', tag: 'Orig#1' },
    ...(userDataRequester !== undefined ? { userData: { requester: userDataRequester, trace: 'keep-me' } } : {}),
  };
}

test('buildSearchCacheKey normalizes text queries while preserving exact URL case', () => {
  assert.equal(
    buildSearchCacheKey({ query: '  Evidências   Chitãozinho  ', source: 'ytmsearch' }),
    'ytmsearch::evidências chitãozinho',
  );
  assert.equal(
    buildSearchCacheKey({ query: 'evidências chitãozinho', source: 'ytmsearch' }),
    buildSearchCacheKey({ query: '  EVIDÊNCIAS  CHITÃOZINHO ', source: 'ytmsearch' }),
  );

  const urlA = buildSearchCacheKey({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  const urlB = buildSearchCacheKey({ query: 'https://www.youtube.com/watch?v=dqw4w9wgxcq' });
  assert.notEqual(urlA, urlB);
  assert.equal(urlA, 'url::https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('SearchCache clones tracks with caller requester and strips stale userData.requester', () => {
  const cache = new SearchCache();
  const originalRequester = { id: 'user-1', tag: 'User#0001' };
  const secondRequester = { id: 'user-2', tag: 'User#0002' };

  const storedInput: GatewaySearchResult = {
    loadType: 'track',
    tracks: [makeTrack('dQw4w9WgXcQ', 'Rick', originalRequester)],
    playlist: null,
    exception: null,
  };
  cache.set({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, storedInput);

  // Mutating caller input after set() must not mutate cached copy
  storedInput.tracks[0].info.title = 'Mutated';

  const hit = cache.get({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, secondRequester);
  assert.ok(hit);
  assert.equal(hit.tracks[0].info.title, 'Rick');
  assert.deepEqual(hit.tracks[0].requester, secondRequester);
  assert.equal(hit.tracks[0].userData?.requester, undefined);
  assert.equal(hit.tracks[0].userData?.trace, 'keep-me');

  // Mutating returned clone must not corrupt subsequent cache hits
  hit.tracks[0].info.title = 'Hacked';
  const hit2 = cache.get({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, originalRequester);
  assert.equal(hit2?.tracks[0].info.title, 'Rick');
});

test('SearchCache ignores error, empty, and oversized playlist results', () => {
  const cache = new SearchCache({ maxPlaylistTracks: 3 });

  cache.set(
    { query: 'err', source: 'ytmsearch' },
    { loadType: 'error', tracks: [makeTrack('1')], playlist: null, exception: { message: 'fail' } },
  );
  cache.set(
    { query: 'empty', source: 'ytmsearch' },
    { loadType: 'empty', tracks: [], playlist: null, exception: null },
  );
  cache.set(
    { query: 'https://www.youtube.com/playlist?list=BIG' },
    {
      loadType: 'playlist',
      tracks: [makeTrack('1'), makeTrack('2'), makeTrack('3'), makeTrack('4')],
      playlist: { name: 'Big', title: 'Big' },
      exception: null,
    },
  );
  assert.equal(cache.size, 0);

  cache.set(
    { query: 'https://www.youtube.com/playlist?list=SMALL' },
    {
      loadType: 'playlist',
      tracks: [makeTrack('1'), makeTrack('2'), makeTrack('3')],
      playlist: { name: 'Small', title: 'Small' },
      exception: null,
    },
  );
  assert.equal(cache.size, 1);
});

test('SearchCache enforces TTL expiration, LRU eviction, and track invalidation', () => {
  let now = 1_000;
  const cache = new SearchCache({ ttlMs: 500, maxEntries: 2, now: () => now });

  cache.set(
    { query: 'q1', source: 'ytmsearch' },
    { loadType: 'search', tracks: [makeTrack('id-1')], playlist: null, exception: null },
  );
  cache.set(
    { query: 'q2', source: 'ytmsearch' },
    { loadType: 'search', tracks: [makeTrack('id-2')], playlist: null, exception: null },
  );

  // Touch q1 so q2 becomes least recently used
  assert.ok(cache.get({ query: 'q1', source: 'ytmsearch' }, { id: 'u' }));

  cache.set(
    { query: 'q3', source: 'ytmsearch' },
    { loadType: 'search', tracks: [makeTrack('id-3')], playlist: null, exception: null },
  );

  assert.equal(cache.size, 2);
  assert.equal(cache.get({ query: 'q2', source: 'ytmsearch' }, { id: 'u' }), null);
  assert.ok(cache.get({ query: 'q1', source: 'ytmsearch' }, { id: 'u' }));
  assert.ok(cache.get({ query: 'q3', source: 'ytmsearch' }, { id: 'u' }));

  // Invalidate by URI (case-insensitive / trailing slash tolerant) and by identifier
  assert.equal(cache.invalidateTrack(undefined, 'HTTPS://WWW.YOUTUBE.COM/WATCH?V=ID-1/'), 1);
  assert.equal(cache.get({ query: 'q1', source: 'ytmsearch' }, { id: 'u' }), null);

  // Advance past TTL for q3
  now += 500;
  assert.equal(cache.get({ query: 'q3', source: 'ytmsearch' }, { id: 'u' }), null);

  cache.set(
    { query: 'q4', source: 'ytmsearch' },
    { loadType: 'search', tracks: [makeTrack('id-4')], playlist: null, exception: null },
  );
  assert.equal(cache.invalidateTrack('id-4', null), 1);
  assert.equal(cache.size, 0);
});
