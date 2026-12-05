'use strict';

// The local model writes old years into searches ("best laptops 2024" in 2026) even with a saved rule
// against it (corrected three times), so the query is fixed in code.

const STALE_YEARS = 3; // older years are history ("1998 world cup") and stay

/** Last few years in a query become the current year, unless the user wrote that year. Links are left alone. */
function freshenQuery(query, userText = '', now = new Date()) {
  const year = now.getFullYear();
  return String(query ?? '').split(/(https?:\/\/\S+)/i)
    .map((part, i) => (i % 2 ? part : part.replace(/\b(?:19|20)\d{2}\b/g, (found) => {
      const stale = Number(found) >= year - STALE_YEARS && Number(found) < year;
      return stale && !String(userText).includes(found) ? String(year) : found;
    })))
    .join('');
}

module.exports = { freshenQuery };
