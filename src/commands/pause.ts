import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { enforceCommandGuards, replyActionResult, runDeferredCommandAction } from './guards.js';
import type { SlashCommand } from './types.js';

export const pauseCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pausa a música atual')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction, context) {
    const guard = await enforceCommandGuards(interaction, context, {
      requireVoice: true,
      requireControl: true,
    });
    if (!guard.ok) {
      return;
    }

    const result = await runDeferredCommandAction(interaction, () =>
      context.musicService.pause(guard.guildId),
    );
    await replyActionResult(interaction, '⏸️ Reprodução Pausada', result);
  },
};
