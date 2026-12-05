'use strict';

// "Pair my phone" / "unpair my phone": the Telegram link (telegram.js). The code is shown on the PC
// only (ctx.telegram.pair puts it on screen); it never goes back through the model.

const telegramTools = {
  telegram_pair: {
    label: () => 'Pairing your phone',
    spec: {
      description: 'Pair the user\'s phone with Jarvis through Telegram ("pair my phone", "connect Telegram"). '
        + 'A one-time code appears on the PC screen; the user sends /start and that code to their Jarvis bot in Telegram. '
        + 'Never repeat or guess the code yourself.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => ctx.telegram.pair(),
  },
  telegram_unpair: {
    label: () => 'Unpairing your phone',
    spec: {
      description: 'Unpair the phone from Jarvis ("unpair my phone", "disconnect Telegram"). The bot stops answering that phone.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => ((await ctx.telegram.unpair()) ? 'The phone is unpaired.' : 'No phone was paired.'),
  },
};

module.exports = { telegramTools };
