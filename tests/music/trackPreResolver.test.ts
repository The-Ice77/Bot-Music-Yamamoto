import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createLogger } from '../../src/utils/logger.ts';
import type {
  GatewayPlayer,
  GatewaySearchQuery,
  GatewaySearchResult,
  GatewayTrack,
} from '../../src/music/musicService.ts';
import {
  TrackPreResolver,
  isMirroredTrack,
  mergePreResolvedTrack,
  selectBestResolvedMatch,
} from '../../src/music/trackPreResolver.ts';

function makeSilentLogger() {
  return createLogger('silent' as any, new PassThrough());
}

function makeSpotifyTrack(id: string, overrides: Partial<GatewayTrack['info']> = {}): GatewayTrack {
  return {
    encoded: `sp-enc-${id}`,
    info: {
      identifier: `sp-${id}`,
      title: `Spotify Song ${id}`,
      author: `Spotify Artist ${id}`,
      duration: 200_000,
      uri: `https://open.spotify.com/track/${id}`,
      artworkUrl: `https://i.scdn.co/image/${id}`,
      isStream: false,
      sourceName: 'spotify',
      isrc: `BRXYZ260000${id}`,
      ...overrides,
    },
    requester: { id: 'req-1', tag: 'Req#1' },
    userData: { requester: { id: 'req-1', tag: 'Req#1' } },
  };
}

function makeYouTubeTrack(id: string, duration = 201_000): GatewayTrack {
  return {
    encoded: `yt-enc-${id}`,
    info: {
      identifier: `yt-${id}`,
      title: `YouTube Video ${id}`,
      author: `YouTube Topic ${id}`,
      duration,
      uri: `https://www.youtube.com/watch?v=${id}`,
      artworkUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      isStream: false,
      sourceName: 'youtube',
      isrc: null,
    },
    requester: { id: 'req-yt' },
  };
}

function makeMockPlayer(tracks: GatewayTrack[]): GatewayPlayer {
  const queueTracks = [...tracks];
  return {
    guildId: 'g1',
    voiceChannelId: 'vc1',
    textChannelId: 'tc1',
    playing: true,
    paused: false,
    volume: 80,
    position: 0,
    repeatMode: 'off',
    connected: true,
    queue: {
      current: makeYouTubeTrack('now'),
      get tracks() {
        return queueTracks;
      },
      add: async () => queueTracks.length,
      shuffle: async () => queueTracks.length,
      splice: async (index: number, amount: number, item?: GatewayTrack | GatewayTrack[]) => {
        const insert = item === undefined ? [] : Array.isArray(item) ? item : [item];
        return queueTracks.splice(index, amount, ...insert);
      },
    },
    connect: async () => {},
    play: async () => {},
    pause: async () => {},
    resume: async () => {},
    skip: async () => {},
    stopPlaying: async () => {},
    setVolume: async () => {},
    setRepeatMode: async () => {},
  };
}

test('isMirroredTrack, selectBestResolvedMatch, and mergePreResolvedTrack handle metadata and candidates', () => {
  assert.equal(isMirroredTrack(makeSpotifyTrack('1')), true);
  assert.equal(isMirroredTrack(makeYouTubeTrack('1')), false);
  assert.equal(isMirroredTrack({ ...makeSpotifyTrack('1'), preResolved: true }), false);
  assert.equal(isMirroredTrack({ info: { title: 'No Source' } }), false);

  const original = makeSpotifyTrack('1', { duration: 200_000 });
  const farMatch = makeYouTubeTrack('far', 280_000);
  const closeMatch = makeYouTubeTrack('close', 202_500);
  const mirroredCandidate = makeSpotifyTrack('mirror');

  assert.equal(
    selectBestResolvedMatch(original, [mirroredCandidate, farMatch, closeMatch])?.info.identifier,
    'yt-close',
  );
  assert.equal(selectBestResolvedMatch(original, [mirroredCandidate]), null);

  const merged = mergePreResolvedTrack(original, closeMatch);
  assert.equal(merged.encoded, 'yt-enc-close');
  assert.equal(merged.info.title, 'Spotify Song 1');
  assert.equal(merged.info.author, 'Spotify Artist 1');
  assert.equal(merged.info.uri, 'https://open.spotify.com/track/1');
  assert.equal(merged.info.artworkUrl, 'https://i.scdn.co/image/1');
  assert.equal(merged.info.sourceName, 'spotify');
  assert.deepEqual(merged.requester, { id: 'req-1', tag: 'Req#1' });
  assert.equal(merged.preResolved, true);
  assert.equal('resolve' in merged, false);
});

test('TrackPreResolver resolves ISRC first, falls back to title/author, deduplicates, and caches', async () => {
  const searchQueries: GatewaySearchQuery[] = [];
  const resolver = new TrackPreResolver({
    logger: makeSilentLogger(),
    search: async (_guildId, query) => {
      searchQueries.push(query);
      if (query.query.includes('BRXYZ2600001')) {
        return {
          loadType: 'search',
          tracks: [makeYouTubeTrack('from-isrc', 200_500)],
          playlist: null,
          exception: null,
        };
      }
      if (query.query.includes('BRXYZ2600002')) {
        return { loadType: 'empty', tracks: [], playlist: null, exception: null };
      }
      return {
        loadType: 'search',
        tracks: [makeYouTubeTrack('from-text', 201_000)],
        playlist: null,
        exception: null,
      };
    },
  });

  // 1. Non-mirrored next track is ignored
  const ytPlayer = makeMockPlayer([makeYouTubeTrack('plain')]);
  assert.equal(resolver.scheduleNext('g1', () => ytPlayer), null);
  assert.equal(searchQueries.length, 0);

  // 2. ISRC resolution + concurrent scheduleNext deduplication
  const sp1 = makeSpotifyTrack('1');
  const player1 = makeMockPlayer([sp1]);
  const pA = resolver.scheduleNext('g1', () => player1);
  const pB = resolver.scheduleNext('g1', () => player1);
  assert.ok(pA);
  assert.equal(pA, pB);
  await pA;

  assert.equal(searchQueries.length, 1);
  assert.deepEqual(searchQueries[0], { query: '"BRXYZ2600001"', source: 'ytmsearch' });
  assert.equal(player1.queue.tracks[0].encoded, 'yt-enc-from-isrc');
  assert.equal(player1.queue.tracks[0].preResolved, true);

  // 3. Second occurrence of sp1 hits internal cache without calling search again
  const sp1Copy = makeSpotifyTrack('1');
  sp1Copy.requester = { id: 'req-2' };
  const player1b = makeMockPlayer([sp1Copy]);
  await resolver.scheduleNext('g1', () => player1b);
  assert.equal(searchQueries.length, 1);
  assert.equal(player1b.queue.tracks[0].encoded, 'yt-enc-from-isrc');
  assert.deepEqual(player1b.queue.tracks[0].requester, { id: 'req-2' });

  // 4. Invalidation forces fresh search
  resolver.invalidate(sp1Copy);
  const sp1Copy2 = makeSpotifyTrack('1');
  const player1c = makeMockPlayer([sp1Copy2]);
  await resolver.scheduleNext('g1', () => player1c);
  assert.equal(searchQueries.length, 2);

  // 5. ISRC returning empty falls back to title + author query
  const sp2 = makeSpotifyTrack('2');
  const player2 = makeMockPlayer([sp2]);
  await resolver.scheduleNext('g2', () => player2);
  assert.equal(searchQueries.length, 4);
  assert.deepEqual(searchQueries[2], { query: '"BRXYZ2600002"', source: 'ytmsearch' });
  assert.deepEqual(searchQueries[3], {
    query: 'Spotify Song 2 Spotify Artist 2',
    source: 'ytmsearch',
  });
  assert.equal(player2.queue.tracks[0].encoded, 'yt-enc-from-text');
});

test('TrackPreResolver handles mid-flight queue removal, search errors, and stop() safely', async () => {
  let resolveSlowSearch!: (res: GatewaySearchResult) => void;
  const resolver = new TrackPreResolver({
    logger: makeSilentLogger(),
    search: () =>
      new Promise((resolve) => {
        resolveSlowSearch = resolve;
      }),
  });

  const sp = makeSpotifyTrack('removed');
  const player = makeMockPlayer([sp]);
  const task = resolver.scheduleNext('g-rem', () => player);
  assert.ok(task);

  // Track removed from queue before search finishes
  await player.queue.splice(0, 1);
  resolveSlowSearch({
    loadType: 'search',
    tracks: [makeYouTubeTrack('late')],
    playlist: null,
    exception: null,
  });
  await task;
  assert.equal(player.queue.tracks.length, 0);

  // Search error is swallowed without throwing
  const failingResolver = new TrackPreResolver({
    logger: makeSilentLogger(),
    search: async () => {
      throw new Error('network down');
    },
  });
  const spErr = makeSpotifyTrack('err');
  const playerErr = makeMockPlayer([spErr]);
  await assert.doesNotReject(() => failingResolver.scheduleNext('g-err', () => playerErr)!);
  assert.equal(playerErr.queue.tracks[0].encoded, 'sp-enc-err');

  // stop() blocks late splice and subsequent schedules
  let resolveStopSearch!: (res: GatewaySearchResult) => void;
  const stoppableResolver = new TrackPreResolver({
    logger: makeSilentLogger(),
    search: () =>
      new Promise((resolve) => {
        resolveStopSearch = resolve;
      }),
  });
  const spStop = makeSpotifyTrack('stop');
  const playerStop = makeMockPlayer([spStop]);
  const stopTask = stoppableResolver.scheduleNext('g-stop', () => playerStop)!;
  stoppableResolver.stop();
  resolveStopSearch({
    loadType: 'search',
    tracks: [makeYouTubeTrack('after-stop')],
    playlist: null,
    exception: null,
  });
  await stopTask;
  assert.equal(playerStop.queue.tracks[0].encoded, 'sp-enc-stop');
  assert.equal(stoppableResolver.scheduleNext('g-stop', () => playerStop), null);
});
