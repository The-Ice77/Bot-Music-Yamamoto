import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { ZodError } from 'zod';
import { loadEnv } from '../../src/config/env.ts';
import { createLogger } from '../../src/utils/logger.ts';

test('loadEnv applies spec defaults and derives spotifyEnabled=false when credentials empty', () => {
  const env = loadEnv({
    DISCORD_TOKEN: 'disc-tok',
    DISCORD_CLIENT_ID: '123456',
    LAVALINK_HOST: 'lavalink',
    LAVALINK_PASSWORD: 'secret-pass',
  });
  assert.equal(env.LAVALINK_PORT, 2333);
  assert.equal(env.LAVALINK_SECURE, false);
  assert.equal(env.DATABASE_PATH, './data/bot.sqlite');
  assert.equal(env.MAX_QUEUE_SIZE, 500);
  assert.equal(env.LOG_LEVEL, 'info');
  assert.equal(env.spotifyEnabled, false);
  assert.deepEqual(env.lavalinkNodes, [
    {
      id: 'main',
      host: 'lavalink',
      port: 2333,
      password: 'secret-pass',
      secure: false,
    },
  ]);
});

test('loadEnv parses booleans, ports, and sets spotifyEnabled=true when both creds provided', () => {
  const env = loadEnv({
    DISCORD_TOKEN: 'disc-tok',
    DISCORD_CLIENT_ID: '123456',
    LAVALINK_HOST: 'localhost',
    LAVALINK_PORT: '2444',
    LAVALINK_SECURE: 'true',
    LAVALINK_PASSWORD: 'pass',
    SPOTIFY_CLIENT_ID: 'sp-id',
    SPOTIFY_CLIENT_SECRET: 'sp-sec',
    MAX_QUEUE_SIZE: '250',
  });
  assert.equal(env.LAVALINK_PORT, 2444);
  assert.equal(env.LAVALINK_SECURE, true);
  assert.equal(env.MAX_QUEUE_SIZE, 250);
  assert.equal(env.spotifyEnabled, true);
});

test('loadEnv treats empty optional fields as undefined and parses LAVALINK_SECURE="false" accurately', () => {
  const env = loadEnv({
    DISCORD_TOKEN: 'disc-tok',
    DISCORD_CLIENT_ID: '123456',
    DEV_GUILD_ID: '',
    LAVALINK_HOST: 'localhost',
    LAVALINK_PASSWORD: 'pass',
    LAVALINK_SECURE: 'false',
    SPOTIFY_CLIENT_ID: '',
    SPOTIFY_CLIENT_SECRET: '',
    SPOTIFY_SP_DC: '',
  });
  assert.equal(env.DEV_GUILD_ID, undefined);
  assert.equal(env.SPOTIFY_CLIENT_ID, undefined);
  assert.equal(env.SPOTIFY_CLIENT_SECRET, undefined);
  assert.equal(env.SPOTIFY_SP_DC, undefined);
  assert.equal(env.LAVALINK_SECURE, false);
  assert.equal(env.spotifyEnabled, false);
});

test('loadEnv throws on missing required variables', () => {
  assert.throws(() => loadEnv({ DISCORD_TOKEN: 'only-token' }));
});

test('createLogger redacts sensitive fields from output', () => {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (c) => chunks.push(c.toString()));
  const logger = createLogger('info', stream);
  logger.info({
    token: 'super-secret-token',
    password: 'lavalink-password',
    nested: { clientSecret: 'sp-secret', authorization: 'Bearer x', spDc: 'cookie' },
  }, 'boot');
  const out = chunks.join('');
  assert.equal(out.includes('super-secret-token'), false);
  assert.equal(out.includes('lavalink-password'), false);
  assert.equal(out.includes('sp-secret'), false);
  assert.equal(out.includes('Bearer x'), false);
  assert.equal(out.includes('cookie'), false);
});

test('loadEnv parses LAVALINK_FALLBACK_NODES pipe format with URL passwords, defaults, and deduplication', () => {
  const env = loadEnv({
    DISCORD_TOKEN: 'disc-tok',
    DISCORD_CLIENT_ID: '123456',
    LAVALINK_HOST: 'primary.example.com',
    LAVALINK_PORT: '443',
    LAVALINK_SECURE: 'true',
    LAVALINK_PASSWORD: 'https://primary.pass/discord',
    LAVALINK_FALLBACK_NODES: [
      'PRIMARY.example.com|443|https://primary.pass/discord|true',
      'lavalinkv4.serenetia.com|443|https://seretia.link/discord',
      'backup.local|2333|plain-secret;node3.example|443|youshallnotpass|true',
    ].join('\n'),
  });

  assert.deepEqual(env.lavalinkNodes, [
    {
      id: 'main',
      host: 'primary.example.com',
      port: 443,
      password: 'https://primary.pass/discord',
      secure: true,
    },
    {
      id: 'fallback-1',
      host: 'lavalinkv4.serenetia.com',
      port: 443,
      password: 'https://seretia.link/discord',
      secure: true,
    },
    {
      id: 'fallback-2',
      host: 'backup.local',
      port: 2333,
      password: 'plain-secret',
      secure: false,
    },
    {
      id: 'fallback-3',
      host: 'node3.example',
      port: 443,
      password: 'youshallnotpass',
      secure: true,
    },
  ]);
});

test('loadEnv parses LAVALINK_FALLBACK_NODES JSON array and prevents id collisions', () => {
  const env = loadEnv({
    DISCORD_TOKEN: 'disc-tok',
    DISCORD_CLIENT_ID: '123456',
    LAVALINK_HOST: 'main.example',
    LAVALINK_PORT: '2333',
    LAVALINK_PASSWORD: 'main-password',
    LAVALINK_FALLBACK_NODES: JSON.stringify([
      { id: 'main', host: 'backup1.example', password: 'p1', secure: true },
      { id: 'eu-ssl', host: 'backup2.example', port: 443, password: 'p2' },
      { host: 'backup3.example', password: 'p3' },
    ]),
  });

  assert.deepEqual(env.lavalinkNodes, [
    {
      id: 'main',
      host: 'main.example',
      port: 2333,
      password: 'main-password',
      secure: false,
    },
    {
      id: 'fallback-1',
      host: 'backup1.example',
      port: 443,
      password: 'p1',
      secure: true,
    },
    {
      id: 'eu-ssl',
      host: 'backup2.example',
      port: 443,
      password: 'p2',
      secure: true,
    },
    {
      id: 'fallback-2',
      host: 'backup3.example',
      port: 2333,
      password: 'p3',
      secure: false,
    },
  ]);
});

test('loadEnv throws ZodError on invalid LAVALINK_FALLBACK_NODES without leaking secrets', () => {
  const secretPass = 'super-secret-fallback-pass-xyz';

  assert.throws(
    () =>
      loadEnv({
        DISCORD_TOKEN: 'disc-tok',
        DISCORD_CLIENT_ID: '123456',
        LAVALINK_HOST: 'localhost',
        LAVALINK_PASSWORD: 'main-pass',
        LAVALINK_FALLBACK_NODES: `bad.host|notaport|${secretPass}`,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ZodError);
      assert.equal(err.message.includes(secretPass), false);
      return true;
    },
  );

  assert.throws(
    () =>
      loadEnv({
        DISCORD_TOKEN: 'disc-tok',
        DISCORD_CLIENT_ID: '123456',
        LAVALINK_HOST: 'localhost',
        LAVALINK_PASSWORD: 'main-pass',
        LAVALINK_FALLBACK_NODES: `[{"host":"bad.host","port":99999,"password":"${secretPass}"}]`,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ZodError);
      assert.equal(err.message.includes(secretPass), false);
      return true;
    },
  );
});
