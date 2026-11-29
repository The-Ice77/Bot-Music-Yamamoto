import type { Client, Guild } from 'discord.js';
import {
  LavalinkManager,
  type LavalinkNode,
  type LavalinkPlayer,
  type LavalinkPlayerVoice,
  type LavalinkTrack,
  type Player,
  type Track,
} from 'lavalink-client';
import { checkBotVoicePermissions } from '../commands/guards.js';
import type { EnvConfig, LavalinkNodeConfig } from '../config/env.js';
import type { SessionStoreRepository } from '../db/sessionStoreRepository.js';
import type { SqliteQueueStore } from '../db/sqliteQueueStore.js';
import type {
  GatewayPlayer,
  GatewaySearchQuery,
  GatewaySearchResult,
  GatewayTrack,
  LavalinkGateway,
  MusicService,
  ResumedPlayerInfo,
  SearchLoadType,
  VoiceChannelCheckResult,
} from '../music/musicService.js';
import type { AppLogger } from '../utils/logger.js';
import { countHumansInVoiceChannel } from './voiceStateHandler.js';

export const MAIN_NODE_ID = 'main';
export const DEFAULT_NODE_RETRY_AMOUNT = 1_000_000;
export const DEFAULT_NODE_RETRY_DELAY_MS = 5_000;
export const MAX_NODE_RETRY_DELAY_MS = 120_000;
export const NODE_STABILITY_WINDOW_MS = 30_000;
export const UNMEASURED_NODE_PING_MS = 150;
export const RAPID_DISCONNECT_SCORE_PENALTY = 500;
export const DEFAULT_NODE_REQUEST_TIMEOUT_MS = 20_000;
export const DEFAULT_NODE_HEARTBEAT_INTERVAL_MS = 45_000;

const SPOTIFY_URI_PATTERN = /^spotify:(track|album|playlist|artist):([A-Za-z0-9_-]+)$/i;
const DISCORD_NOT_FOUND_OR_FORBIDDEN = new Set([10003, 10004]);
const DISCORD_MISSING_PERMS = new Set([50001, 50013]);
const DELIBERATE_DISCONNECT_REASONS = new Set([
  'SIGINT',
  'SIGTERM',
  'manual',
  'startup_failure',
  'Node-Destroy',
  'Node-Disconnect',
]);

export interface CreateLavalinkManagerDeps {
  client: Client;
  env: EnvConfig;
  queueStore: SqliteQueueStore;
  sessionStore: SessionStoreRepository;
  logger: AppLogger;
}

export interface LavalinkBridge {
  lavalink: LavalinkManager;
  gateway: LavalinkGateway;
  bindEvents(musicService: MusicService): void;
}

function transformRequester(requester: unknown): unknown {
  if (!requester || typeof requester !== 'object') {
    return requester;
  }

  const record = requester as Record<string, unknown>;
  const id = typeof record.id === 'string' && record.id.length > 0 ? record.id : undefined;
  const tag = typeof record.tag === 'string' && record.tag.length > 0 ? record.tag : undefined;
  const username =
    typeof record.username === 'string' && record.username.length > 0 ? record.username : undefined;

  if (!id && !tag && !username) {
    return requester;
  }

  return {
    ...(id ? { id } : {}),
    ...(tag ? { tag } : {}),
    ...(username ? { username } : {}),
  };
}

function normalizeSearchQuery(searchQuery: GatewaySearchQuery): GatewaySearchQuery {
  if (searchQuery.source) {
    return searchQuery;
  }
  const match = SPOTIFY_URI_PATTERN.exec(searchQuery.query.trim());
  if (!match) {
    return searchQuery;
  }
  return {
    query: `https://open.spotify.com/${match[1].toLowerCase()}/${match[2]}`,
  };
}

function extractDiscordErrorCode(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : null;
}

function toGatewayTrack(track: Track | null | undefined): GatewayTrack | null {
  if (!track) {
    return null;
  }
  return track as unknown as GatewayTrack;
}

function safeBuildTrack(
  lavalink: LavalinkManager,
  rawTrack: LavalinkTrack | undefined,
): GatewayTrack | null {
  if (!rawTrack) {
    return null;
  }
  try {
    const built = lavalink.utils.buildTrack(rawTrack, rawTrack.userData?.requester);
    return toGatewayTrack(built);
  } catch {
    return null;
  }
}

function resolveNodeConfigs(env: EnvConfig): LavalinkNodeConfig[] {
  if (env.lavalinkNodes && env.lavalinkNodes.length > 0) {
    return env.lavalinkNodes;
  }
  return [
    {
      id: MAIN_NODE_ID,
      host: env.LAVALINK_HOST,
      port: env.LAVALINK_PORT,
      password: env.LAVALINK_PASSWORD,
      secure: env.LAVALINK_SECURE,
    },
  ];
}

function isNodeReady(node: LavalinkNode | null | undefined): boolean {
  return Boolean(node && node.connected && node.sessionId && node.info);
}

function finiteNonNegative(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Computes a health/latency penalty score for a ready Lavalink node (lower is better).
 * Unmeasured heartbeat pings use `UNMEASURED_NODE_PING_MS` so newly opened/flapping nodes
 * do not artificially outrank a healthy node with real measured ping.
 */
export function scoreLavalinkNode(node: LavalinkNode, rapidDisconnectStreak = 0): number {
  const rawPing = node.heartBeatPing;
  const ping =
    typeof rawPing === 'number' && Number.isFinite(rawPing) && rawPing > 0
      ? rawPing
      : UNMEASURED_NODE_PING_MS;
  const lavalinkLoad = finiteNonNegative(node.stats?.cpu?.lavalinkLoad);
  const systemLoad = finiteNonNegative(node.stats?.cpu?.systemLoad);
  const frameDeficit = finiteNonNegative(node.stats?.frameStats?.deficit);
  const playingPlayers = finiteNonNegative(node.stats?.playingPlayers);
  const overloadPenalty = lavalinkLoad >= 0.85 || systemLoad >= 0.9 ? 1000 : 0;
  const instabilityPenalty = Math.max(0, rapidDisconnectStreak) * RAPID_DISCONNECT_SCORE_PENALTY;

  return (
    ping +
    lavalinkLoad * 500 +
    systemLoad * 200 +
    frameDeficit * 2 +
    playingPlayers * 2 +
    overloadPenalty +
    instabilityPenalty
  );
}

interface NodeHealthState {
  rapidDisconnectStreak: number;
  connectedAt: number | null;
  stabilityTimer: NodeJS.Timeout | null;
}

/**
 * Creates a `LavalinkManager` configured for SQLite queue/session persistence,
 * `ytmsearch` fallback, and `MusicService`-owned disconnect/circuit-breaker lifecycles.
 */
export function createLavalinkManager(deps: CreateLavalinkManagerDeps): LavalinkBridge {
  const nodeConfigs = resolveNodeConfigs(deps.env);
  const pendingAutoAdvance = new Map<string, GatewayTrack[]>();
  const resumedVoices = new Map<string, LavalinkPlayerVoice>();
  const nodeHealth = new Map<string, NodeHealthState>();

  function getNodeHealth(nodeId: string): NodeHealthState {
    let state = nodeHealth.get(nodeId);
    if (!state) {
      state = { rapidDisconnectStreak: 0, connectedAt: null, stabilityTimer: null };
      nodeHealth.set(nodeId, state);
    }
    return state;
  }

  function clearStabilityTimer(state: NodeHealthState): void {
    if (state.stabilityTimer) {
      clearTimeout(state.stabilityTimer);
      state.stabilityTimer = null;
    }
  }

  function resetNodeHealth(node: LavalinkNode, state: NodeHealthState): void {
    state.rapidDisconnectStreak = 0;
    node.options.retryDelay = DEFAULT_NODE_RETRY_DELAY_MS;
  }

  function sendVoiceDisconnectPacket(guildId: string): void {
    deps.client.guilds.cache.get(guildId)?.shard?.send({
      op: 4,
      d: {
        guild_id: guildId,
        channel_id: null,
        self_mute: false,
        self_deaf: false,
      },
    });
  }

  const lavalink = new LavalinkManager({
    nodes: nodeConfigs.map((nodeCfg) => ({
      id: nodeCfg.id,
      host: nodeCfg.host,
      port: nodeCfg.port,
      authorization: nodeCfg.password,
      secure: nodeCfg.secure,
      sessionId: deps.sessionStore.getNodeSessionId(nodeCfg.id) ?? undefined,
      retryAmount: DEFAULT_NODE_RETRY_AMOUNT,
      retryDelay: DEFAULT_NODE_RETRY_DELAY_MS,
      requestSignalTimeoutMS: DEFAULT_NODE_REQUEST_TIMEOUT_MS,
      heartBeatInterval: DEFAULT_NODE_HEARTBEAT_INTERVAL_MS,
      closeOnError: false,
    })),
    sendToShard: (guildId, payload) => {
      deps.client.guilds.cache.get(guildId)?.shard?.send(payload);
    },
    client: {
      id: deps.env.DISCORD_CLIENT_ID,
      username: deps.client.user?.username ?? 'DiscordMusicBot',
    },
    autoMove: true,
    autoSkip: true,
    autoSkipOnResolveError: true,
    queueOptions: {
      maxPreviousTracks: 25,
      queueStore: deps.queueStore,
    },
    playerOptions: {
      defaultSearchPlatform: 'ytmsearch',
      onDisconnect: {
        autoReconnect: false,
        destroyPlayer: false,
      },
      onEmptyQueue: {
        autoPlayFunction: undefined,
      },
      maxErrorsPerTime: {
        threshold: 0,
        maxAmount: 0,
      },
      requesterTransformer: transformRequester,
    },
  });

  function wrapPlayer(player: Player): GatewayPlayer {
    const queue = {
      get current(): GatewayTrack | null {
        return toGatewayTrack(player.queue.current as Track | null);
      },
      set current(value: GatewayTrack | null) {
        player.queue.current = value as Track | null;
      },
      get tracks(): readonly GatewayTrack[] {
        const snapshot = pendingAutoAdvance.get(player.guildId);
        if (snapshot && snapshot.length > 0) {
          return snapshot;
        }
        return player.queue.tracks as unknown as readonly GatewayTrack[];
      },
      add: (tracks: GatewayTrack | GatewayTrack[], index?: number) =>
        player.queue.add(tracks as unknown as Track | Track[], index),
      shuffle: () => player.queue.shuffle(),
      splice: (index: number, amount: number, tracks?: GatewayTrack | GatewayTrack[]) =>
        tracks === undefined
          ? player.queue.splice(index, amount)
          : player.queue.splice(index, amount, tracks as unknown as Track | Track[]),
    };

    return {
      get nodeId() {
        return player.node?.id ?? null;
      },
      get guildId() {
        return player.guildId;
      },
      get voiceChannelId() {
        return player.voiceChannelId;
      },
      get textChannelId() {
        return player.textChannelId;
      },
      set textChannelId(value: string | null) {
        player.textChannelId = value;
      },
      get playing() {
        return player.playing;
      },
      get paused() {
        return player.paused;
      },
      get volume() {
        return player.volume;
      },
      get position() {
        return player.position;
      },
      get repeatMode() {
        return player.repeatMode;
      },
      get connected() {
        return player.connected;
      },
      queue,
      connect: async () => {
        await ensurePlayerOnReadyNode(player);
        return player.connect();
      },
      play: async () => {
        await ensurePlayerOnReadyNode(player);
        return player.play();
      },
      pause: async () => {
        await ensurePlayerOnReadyNode(player);
        const prevPaused = player.paused;
        const prevPlaying = player.playing;
        const prevLastPositionChange = player.lastPositionChange;
        try {
          return await player.pause();
        } catch (error) {
          player.paused = prevPaused;
          player.playing = prevPlaying;
          player.lastPositionChange = prevLastPositionChange;
          throw error;
        }
      },
      resume: async () => {
        await ensurePlayerOnReadyNode(player);
        const prevPaused = player.paused;
        const prevPlaying = player.playing;
        try {
          return await player.resume();
        } catch (error) {
          player.paused = prevPaused;
          player.playing = prevPlaying;
          throw error;
        }
      },
      skip: async (skipTo = 1, throwError = true) => {
        if (skipTo === 1 && pendingAutoAdvance.delete(player.guildId)) {
          return player;
        }

        await ensurePlayerOnReadyNode(player);

        if ((player.playing || player.queue.current) && skipTo >= 1 && typeof player.play === 'function') {
          if (!player.queue.tracks.length || skipTo > player.queue.tracks.length) {
            if (throwError) {
              throw new RangeError("Can't skip more than the queue size");
            }
            return player;
          }

          const prevCurrent = player.queue.current;
          const prevTracks = [...player.queue.tracks];
          const prevPrevious = [...player.queue.previous];

          const previousCurrent = player.queue.current;
          if (skipTo > 1) {
            player.queue.tracks.splice(0, skipTo - 1);
          }

          if (previousCurrent) {
            const isPreviousTrackMarker = Boolean(
              (previousCurrent as { pluginInfo?: { clientData?: { previousTrack?: boolean } } })
                .pluginInfo?.clientData?.previousTrack,
            );
            if (!isPreviousTrackMarker) {
              player.queue.previous.unshift(previousCurrent);
              const maxPreviousTracks = player.queue.options?.maxPreviousTracks ?? 25;
              if (player.queue.previous.length > maxPreviousTracks) {
                player.queue.previous.splice(maxPreviousTracks);
              }
            }
            if (player.repeatMode === 'queue') {
              player.queue.tracks.push(previousCurrent);
            }
          }

          const nextTrack = player.queue.tracks.shift();
          if (nextTrack) {
            try {
              await player.play({
                clientTrack: nextTrack,
                noReplace: false,
                paused: false,
              });
              return player;
            } catch (error) {
              player.queue.current = prevCurrent;
              player.queue.tracks.splice(0, player.queue.tracks.length, ...prevTracks);
              player.queue.previous.splice(0, player.queue.previous.length, ...prevPrevious);
              throw error;
            }
          }
        }

        return player.skip(skipTo, throwError);
      },
      stopPlaying: async (clearQueue = true, executeAutoplay = false) => {
        pendingAutoAdvance.delete(player.guildId);
        await ensurePlayerOnReadyNode(player);
        try {
          return await player.stopPlaying(clearQueue, executeAutoplay);
        } catch (error) {
          deps.logger.warn(
            { err: error, guildId: player.guildId, nodeId: player.node?.id ?? null },
            'Falha ao enviar stopPlaying ao nó Lavalink; limpando estado local',
          );
          if (clearQueue && player.queue.tracks.length > 0) {
            await player.queue.splice(0, player.queue.tracks.length).catch(() => {
              player.queue.tracks.splice(0, player.queue.tracks.length);
            });
          }
          return player;
        } finally {
          player.queue.current = null;
          player.playing = false;
          player.paused = false;
        }
      },
      setVolume: async (volume: number) => {
        await ensurePlayerOnReadyNode(player);
        const prevVolume = player.volume;
        const prevLavalinkVolume = player.lavalinkVolume;
        try {
          return await player.setVolume(volume);
        } catch (error) {
          player.volume = prevVolume;
          player.lavalinkVolume = prevLavalinkVolume;
          throw error;
        }
      },
      setRepeatMode: (mode) => player.setRepeatMode(mode),
      changeVoiceState: (data) => player.changeVoiceState(data),
    };
  }

  function findConnectedNode(): LavalinkNode | null {
    let bestNode: LavalinkNode | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const node of lavalink.nodeManager.nodes.values()) {
      if (!isNodeReady(node)) {
        continue;
      }
      const health = getNodeHealth(node.id);
      const score = scoreLavalinkNode(node, health.rapidDisconnectStreak);
      if (score < bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    return bestNode;
  }

  async function ensurePlayerOnReadyNode(player: Player): Promise<void> {
    if (isNodeReady(player.node)) {
      return;
    }
    const readyNode = findConnectedNode();
    if (!readyNode || readyNode.id === player.node?.id) {
      return;
    }

    const fromNodeId = player.node?.id ?? null;
    if (player.voice?.endpoint && player.voice?.sessionId && player.voice?.token) {
      try {
        await player.changeNode(readyNode, false);
      } catch {
        player.node = readyNode;
      }
    } else {
      player.node = readyNode;
    }

    deps.logger.info(
      { guildId: player.guildId, fromNodeId, toNodeId: readyNode.id },
      'Player redirecionado para nó Lavalink saudável',
    );
  }

  const gateway: LavalinkGateway = {
    hasConnectedNode(): boolean {
      return findConnectedNode() !== null;
    },

    isDiscordReady(): boolean {
      return deps.client.isReady();
    },

    isVoiceChannelEmpty(guildId: string): boolean {
      const guild = deps.client.guilds.cache.get(guildId);
      const botChannelId = guild?.members?.me?.voice?.channelId ?? null;
      if (!guild || !botChannelId) {
        return false;
      }
      const channel = guild.channels.cache.get(botChannelId);
      return countHumansInVoiceChannel(channel) === 0;
    },

    isBotInVoiceChannel(guildId: string): boolean {
      return Boolean(deps.client.guilds.cache.get(guildId)?.members?.me?.voice?.channelId);
    },

    async forceDisconnectVoice(guildId: string): Promise<void> {
      sendVoiceDisconnectPacket(guildId);
    },

    getPlayer(guildId: string): GatewayPlayer | null {
      const player = lavalink.getPlayer(guildId);
      return player ? wrapPlayer(player) : null;
    },

    createPlayer(options): GatewayPlayer {
      const readyNode = findConnectedNode();
      const player = lavalink.createPlayer({
        guildId: options.guildId,
        voiceChannelId: options.voiceChannelId,
        textChannelId: options.textChannelId,
        volume: options.volume,
        selfDeaf: options.selfDeaf ?? true,
        ...(readyNode ? { node: readyNode } : {}),
      });
      return wrapPlayer(player);
    },

    async destroyPlayer(guildId: string, reason?: string): Promise<void> {
      pendingAutoAdvance.delete(guildId);
      const existing = lavalink.getPlayer(guildId);
      if (!existing) {
        return;
      }

      try {
        await lavalink.destroyPlayer(guildId, reason);
      } catch (error) {
        deps.logger.warn(
          { err: error, guildId, nodeId: existing.node?.id ?? null, reason },
          'Falha ao destruir player no nó Lavalink; encerrando conexão de voz e estado local',
        );
        sendVoiceDisconnectPacket(guildId);
        const stillPresent = lavalink.getPlayer(guildId);
        if (stillPresent) {
          stillPresent.setData('internal_destroywithoutdisconnect', true);
          stillPresent.connected = false;
          lavalink.deletePlayer(guildId);
        }
        await deps.queueStore.delete(guildId).catch(() => undefined);
      }
    },

    async search(
      guildId: string,
      searchQuery: GatewaySearchQuery,
      requester: unknown,
    ): Promise<GatewaySearchResult> {
      const normalized = normalizeSearchQuery(searchQuery);
      const existingPlayer = lavalink.getPlayer(guildId);
      const node =
        existingPlayer && isNodeReady(existingPlayer.node)
          ? existingPlayer.node
          : findConnectedNode();

      if (!node) {
        throw new Error('Nenhum nó Lavalink conectado disponível para busca.');
      }

      const rawResult = await node.search(
        normalized.source
          ? { query: normalized.query, source: normalized.source }
          : { query: normalized.query },
        requester,
      );

      return {
        loadType: rawResult.loadType as SearchLoadType,
        tracks: rawResult.tracks as unknown as GatewayTrack[],
        playlist: rawResult.playlist
          ? {
              name: rawResult.playlist.name,
              title: rawResult.playlist.title,
              uri: rawResult.playlist.uri ?? null,
            }
          : null,
        exception: rawResult.exception
          ? {
              message: rawResult.exception.message,
              severity: rawResult.exception.severity,
              cause: rawResult.exception.cause,
            }
          : null,
      };
    },

    async updateSession(
      nodeId: string,
      resuming: boolean,
      timeoutSeconds: number,
    ): Promise<void> {
      const node = lavalink.nodeManager.getNode(nodeId);
      if (!node) {
        return;
      }
      await node.updateSession(resuming, timeoutSeconds);
    },

    async rehydratePlayer(options): Promise<GatewayPlayer | null> {
      const player = lavalink.createPlayer({
        guildId: options.guildId,
        voiceChannelId: options.voiceChannelId,
        textChannelId: options.textChannelId ?? undefined,
        volume: options.volume,
        selfDeaf: true,
      });

      const storedQueueRaw = await deps.queueStore.get(options.guildId);
      if (storedQueueRaw !== undefined) {
        try {
          await player.queue.utils.sync(true, true);
        } catch (error) {
          deps.logger.warn(
            { err: error, guildId: options.guildId },
            'Falha ao sincronizar fila persistida durante reidratação',
          );
        }
      }

      player.connected = true;
      player.paused = options.paused;
      player.repeatMode = options.repeatMode;
      player.voiceChannelId = options.voiceChannelId;
      player.textChannelId = options.textChannelId;
      player.queue.current = (options.currentTrack as Track | null) ?? null;
      player.playing = Boolean(player.queue.current);

      const voice = resumedVoices.get(options.guildId);
      if (voice) {
        resumedVoices.delete(options.guildId);
        player.voice = {
          token: voice.token,
          endpoint: voice.endpoint,
          sessionId: voice.sessionId,
          channelId: voice.channelId ?? options.voiceChannelId,
        };
      }

      return wrapPlayer(player);
    },

    async validateVoiceChannel(
      guildId: string,
      voiceChannelId: string,
    ): Promise<VoiceChannelCheckResult> {
      let guild: Guild | null = deps.client.guilds.cache.get(guildId) ?? null;
      if (!guild) {
        try {
          guild = await deps.client.guilds.fetch(guildId);
        } catch (error) {
          const code = extractDiscordErrorCode(error);
          if (code !== null && (DISCORD_NOT_FOUND_OR_FORBIDDEN.has(code) || DISCORD_MISSING_PERMS.has(code))) {
            return { ok: false, reason: 'GUILD_NOT_FOUND' };
          }
          return { ok: false, reason: 'TRANSIENT_ERROR', message: String(error) };
        }
      }

      let channel = guild.channels.cache.get(voiceChannelId) ?? null;
      if (!channel) {
        try {
          channel = await guild.channels.fetch(voiceChannelId);
        } catch (error) {
          const code = extractDiscordErrorCode(error);
          if (code === 10004) {
            return { ok: false, reason: 'GUILD_NOT_FOUND' };
          }
          if (code === 10003) {
            return { ok: false, reason: 'CHANNEL_NOT_FOUND' };
          }
          if (code !== null && DISCORD_MISSING_PERMS.has(code)) {
            return { ok: false, reason: 'MISSING_PERMISSIONS' };
          }
          return { ok: false, reason: 'TRANSIENT_ERROR', message: String(error) };
        }
      }

      if (!channel || !channel.isVoiceBased()) {
        return { ok: false, reason: 'CHANNEL_NOT_FOUND' };
      }

      let botMember = guild.members.me ?? null;
      if (!botMember) {
        try {
          botMember = await guild.members.fetchMe();
        } catch (error) {
          const code = extractDiscordErrorCode(error);
          if (code !== null && DISCORD_MISSING_PERMS.has(code)) {
            return { ok: false, reason: 'MISSING_PERMISSIONS' };
          }
          return { ok: false, reason: 'TRANSIENT_ERROR', message: String(error) };
        }
      }

      const permsCheck = checkBotVoicePermissions(channel, botMember);
      if (!permsCheck.ok) {
        return {
          ok: false,
          reason: 'MISSING_PERMISSIONS',
          message: permsCheck.missing.join(', '),
        };
      }

      return { ok: true };
    },
  };

  function safeAsync(label: string, fn: () => Promise<void>): void {
    void fn().catch((error) => {
      deps.logger.error({ err: error, event: label }, 'Erro não tratado em evento do Lavalink');
    });
  }

  function bindEvents(musicService: MusicService): void {
    lavalink.nodeManager.on('connect', (node) => {
      if (!node.connected) {
        node.info = null;
        deps.logger.debug(
          { nodeId: node.id, host: node.options.host },
          'Evento connect ignorado porque o socket do nó Lavalink já foi encerrado',
        );
        return;
      }

      const state = getNodeHealth(node.id);
      clearStabilityTimer(state);
      state.connectedAt = Date.now();
      const stabilityTimer = setTimeout(() => {
        if (node.connected) {
          resetNodeHealth(node, state);
        }
        state.stabilityTimer = null;
      }, NODE_STABILITY_WINDOW_MS);
      stabilityTimer.unref?.();
      state.stabilityTimer = stabilityTimer;

      deps.logger.info(
        {
          nodeId: node.id,
          host: node.options.host,
          version: node.info?.version?.semver,
        },
        'WebSocket do nó Lavalink conectado',
      );
      safeAsync('nodeConnectRejoin247', async () => {
        await musicService.rejoin247Guilds?.();
      });
    });

    lavalink.nodeManager.on('disconnect', (node, reason) => {
      const state = getNodeHealth(node.id);
      clearStabilityTimer(state);

      // lavalink-client retains stale node.info/node.sessionId across WS closes; clear them here.
      node.info = null;
      node.sessionId = null;

      const reasonText =
        reason && typeof reason === 'object' && 'reason' in reason
          ? String((reason as { reason?: unknown }).reason ?? '')
          : '';
      const isDeliberate = DELIBERATE_DISCONNECT_REASONS.has(reasonText);

      if (!isDeliberate) {
        const wasShortLived =
          state.connectedAt === null || Date.now() - state.connectedAt < NODE_STABILITY_WINDOW_MS;
        state.rapidDisconnectStreak = wasShortLived ? state.rapidDisconnectStreak + 1 : 1;
        state.connectedAt = null;

        const nextRetryDelay = Math.min(
          MAX_NODE_RETRY_DELAY_MS,
          DEFAULT_NODE_RETRY_DELAY_MS * 2 ** Math.max(0, state.rapidDisconnectStreak - 1),
        );
        node.options.retryDelay = nextRetryDelay;

        if (state.rapidDisconnectStreak >= 3) {
          const hasPlayersOnNode = Array.from(lavalink.players.values()).some(
            (player) => player.node?.id === node.id,
          );
          if (!hasPlayersOnNode) {
            node.options.sessionId = undefined;
          }
        }

        const logPayload = {
          nodeId: node.id,
          host: node.options.host,
          reason,
          rapidDisconnectStreak: state.rapidDisconnectStreak,
          retryDelayMs: nextRetryDelay,
        };
        if (state.rapidDisconnectStreak <= 3 || state.rapidDisconnectStreak % 5 === 0) {
          deps.logger.warn(logPayload, 'Nó Lavalink desconectado');
        } else {
          deps.logger.debug(logPayload, 'Nó Lavalink desconectado (backoff ativo)');
        }
        return;
      }

      state.connectedAt = null;
      deps.logger.warn(
        { nodeId: node.id, host: node.options.host, reason },
        'Nó Lavalink desconectado',
      );
    });

    lavalink.nodeManager.on('reconnecting', (node) => {
      const state = getNodeHealth(node.id);
      const logPayload = {
        nodeId: node.id,
        host: node.options.host,
        retryDelayMs: node.options.retryDelay,
      };
      if (state.rapidDisconnectStreak <= 3 || state.rapidDisconnectStreak % 5 === 0) {
        deps.logger.info(logPayload, 'Reconectando ao nó Lavalink...');
      } else {
        deps.logger.debug(logPayload, 'Reconectando ao nó Lavalink...');
      }
    });

    lavalink.nodeManager.on('error', (node, error) => {
      deps.logger.error(
        { nodeId: node.id, host: node.options.host, err: error },
        'Erro no nó Lavalink',
      );
      if (node.connected && !node.info) {
        deps.logger.warn(
          { nodeId: node.id, host: node.options.host },
          'Nó Lavalink conectado sem /v4/info; encerrando socket com segurança para reconectar',
        );
        (
          node as unknown as {
            resetAckTimeouts?: (heartbeat?: boolean, ping?: boolean) => void;
          }
        ).resetAckTimeouts?.(true, true);
        node.disconnect('MissingNodeInfo');
      }
    });

    lavalink.nodeManager.on('raw', (node, payload) => {
      if (!payload || typeof payload !== 'object') {
        return;
      }
      const record = payload as { op?: unknown; resumed?: unknown; sessionId?: unknown };
      if (record.op === 'stats') {
        const state = getNodeHealth(node.id);
        if (state.connectedAt !== null && Date.now() - state.connectedAt >= NODE_STABILITY_WINDOW_MS) {
          clearStabilityTimer(state);
          resetNodeHealth(node, state);
        }
        return;
      }
      if (
        record.op === 'ready' &&
        record.resumed === false &&
        typeof record.sessionId === 'string'
      ) {
        const sessionId = record.sessionId;
        node.options.sessionId = sessionId;
        // Wait a microtask so lavalink-client sets node.sessionId immediately after emitting 'raw'.
        queueMicrotask(() => {
          safeAsync('nodeReadyFresh', async () => {
            for (const player of Array.from(lavalink.players.values())) {
              if (player.node?.id === node.id) {
                player.setData('internal_destroywithoutdisconnect', true);
                player.connected = false;
                lavalink.deletePlayer(player.guildId);
              }
            }
            if (!node.connected) {
              return;
            }
            await musicService.handleNodeConnect(node.id, sessionId);
            await musicService.handleFreshNodeSession(node.id, sessionId);
          });
        });
      }
    });

    lavalink.nodeManager.on('resumed', (node, payload, rawPlayers) => {
      node.options.sessionId = payload.sessionId;
      safeAsync('nodeResumed', async () => {
        const playersArray: LavalinkPlayer[] = Array.isArray(rawPlayers) ? rawPlayers : [];
        resumedVoices.clear();
        for (const lp of playersArray) {
          if (lp.voice) {
            resumedVoices.set(lp.guildId, lp.voice);
          }
        }

        const resumedPlayers: ResumedPlayerInfo[] = playersArray.map((lp) => ({
          guildId: lp.guildId,
          voiceChannelId: lp.voice?.channelId ?? null,
          volume: lp.volume,
          paused: lp.paused,
          currentTrack: safeBuildTrack(lavalink, lp.track),
        }));

        try {
          await musicService.handleNodeConnect(node.id, payload.sessionId);
          await musicService.handleNodeResumed(node.id, payload.sessionId, resumedPlayers);
        } finally {
          resumedVoices.clear();
        }
      });
    });

    lavalink.on('trackStart', (player, track) => {
      safeAsync('trackStart', () =>
        musicService.handleTrackStart(player.guildId, toGatewayTrack(track)),
      );
    });

    lavalink.on('trackEnd', (player, _track, payload) => {
      musicService.handleTrackEnd?.(player.guildId, payload?.reason);
    });

    lavalink.on('trackError', (player, track, payload) => {
      safeAsync('trackError', async () => {
        if (player.queue.tracks.length > 0) {
          pendingAutoAdvance.set(
            player.guildId,
            [...(player.queue.tracks as unknown as GatewayTrack[])],
          );
        }
        try {
          const reason =
            payload && typeof payload === 'object' && 'exception' in payload
              ? (payload as { exception?: { message?: string } }).exception?.message
              : payload instanceof Error
                ? payload.message
                : undefined;
          await musicService.handleTrackError(
            player.guildId,
            toGatewayTrack(track as Track | null),
            reason,
          );
        } finally {
          pendingAutoAdvance.delete(player.guildId);
        }
      });
    });

    lavalink.on('trackStuck', (player, track, payload) => {
      safeAsync('trackStuck', async () => {
        if (player.queue.tracks.length > 0) {
          pendingAutoAdvance.set(
            player.guildId,
            [...(player.queue.tracks as unknown as GatewayTrack[])],
          );
        }
        try {
          await musicService.handleTrackStuck(
            player.guildId,
            toGatewayTrack(track),
            payload?.thresholdMs,
          );
        } finally {
          pendingAutoAdvance.delete(player.guildId);
        }
      });
    });

    lavalink.on('queueEnd', (player) => {
      safeAsync('queueEnd', () => musicService.handleQueueEnd(player.guildId));
    });

    lavalink.on('playerSocketClosed', (player, payload) => {
      deps.logger.warn(
        {
          guildId: player.guildId,
          code: payload.code,
          reason: payload.reason,
          byRemote: payload.byRemote,
        },
        'WebSocket de voz fechado pelo Discord/Lavalink',
      );
    });
  }

  return { lavalink, gateway, bindEvents };
}
