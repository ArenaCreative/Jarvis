'use strict';

// Focus mode: Jarvis steps out of the way so the PC is yours. Turning it on frees every model Ollama holds
// (games.js unloadModels), pauses the HUD animation (the renderer listens to `jarvis:focus`) and stops the
// hourly reflection from loading the model (main.js checks isOn). Typing or speaking to Jarvis still works:
// the model simply reloads on the next request. State lives in memory; settings.focusMode only sets the start state.

/**
 * @param {{ readSettings?: () => object, unload: () => Promise<{freedBytes:number,failed:string[]}>,
 *   onChange?: (on: boolean) => void }} deps
 */
function createFocus({ readSettings = () => ({}), unload, onChange = () => {} }) {
  let on = false;
  try { on = readSettings().focusMode === true; } catch { on = false; }

  return {
    isOn: () => on,
    /** @returns {Promise<string>} one plain line about what happened */
    async set(next) {
      const value = next === true;
      if (value === on) return value ? 'Focus mode is already on.' : 'Focus mode is already off.';
      on = value;
      onChange(on);
      if (!on) return 'Focus mode off. The model loads again on my next answer.';
      let freed = '';
      try {
        const { freedBytes, failed } = await unload();
        freed = failed.length ? ' I could not free every model.' : freedBytes > 0 ? ` Freed ${(freedBytes / 1024 ** 3).toFixed(1)} GB of GPU memory.` : '';
      } catch {
        freed = ' I could not free the models.';
      }
      return `Focus mode on. The rings are paused and background model work is off.${freed}`;
    },
    toggle() { return this.set(!on); },
  };
}

const focusTools = {
  focus_mode: {
    label: (a) => (a.on === false ? 'Leaving focus mode' : 'Entering focus mode'),
    spec: {
      description: 'Focus mode on/off: frees GPU memory, pauses rings.',
      parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
    },
    run: async (a, ctx) => {
      if (!ctx.focus) return 'Focus mode is not available.';
      return ctx.focus.set(a.on !== false);
    },
  },
};

module.exports = { createFocus, focusTools };
