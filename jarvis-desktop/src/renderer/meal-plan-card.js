// The meal plan card (main/meal-plan.js cardOf): one row per slot with day, meal, recipe, time, rating and
// the rules it was checked against; the recipe link opens through the "open source" IPC, which only opens
// links main showed in the Links list. Recipe names and rules are web/profile text: textContent only.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {{ title: string, wants: string, notes: string[], slots: { day: string, meal: string, name: string, time: string,
 *   rating: number|null, url: string, rules: string, reason: string }[] }} plan
 * @param {{ openSource(url: string): void }} app
 * @returns {HTMLElement|null}
 */
export function createMealPlanCard(plan, { openSource }) {
  if (!plan || typeof plan.title !== 'string' || !Array.isArray(plan.slots)) return null;
  const card = el('div', 'msg assistant card meal-plan');
  card.append(el('div', 'card-title', `🍽 ${plan.title}`));
  if (plan.wants) card.append(el('div', 'brief-meta', `Wanted: ${plan.wants}`));
  for (const s of plan.slots) {
    const row = el('div', 'meal-row');
    row.append(el('div', 'brief-meta', `${s.day} · ${s.meal}`));
    if (s.name) {
      const bits = [s.time, s.rating ? `${Number(s.rating).toFixed(1)}★` : ''].filter(Boolean).join(' · ');
      row.append(el('div', 'meal-name', s.name + (bits ? ` — ${bits}` : '')));
      if (s.rules) row.append(el('div', 'brief-meta', `Checked: ${s.rules}`));
      if (s.url) {
        const open = el('button', 'mini', 'Open recipe');
        open.type = 'button';
        open.addEventListener('click', () => openSource(s.url));
        row.append(open);
      }
    } else {
      row.append(el('div', 'meal-name', `No recipe: ${s.reason || 'nothing fit'}`));
    }
    card.append(row);
  }
  for (const note of plan.notes || []) card.append(el('div', 'brief-meta', note));
  return card;
}
