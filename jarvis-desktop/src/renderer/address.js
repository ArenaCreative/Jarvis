// How Jarvis addresses the user in canned spoken lines (", boss"). Fed by Settings > Profile; with no
// name or nickname set it is empty, so nothing is assumed about the person.

let pool = [];

export function setAddress(profile) {
  const nick = Array.isArray(profile?.nicknames) ? profile.nicknames.filter(Boolean) : [];
  pool = nick.length ? nick : profile?.name ? [profile.name] : [];
}

/** ", boss" for a nickname, or "" when none is set. Put it right after a word: `Right away${addressSuffix()}.` */
export function addressSuffix() {
  return pool.length ? `, ${pool[Math.floor(Math.random() * pool.length)]}` : '';
}

export async function loadAddress() {
  try {
    const res = await window.jarvis.settings.get();
    if (res?.ok) setAddress(res.profile);
  } catch { /* keep the previous value */ }
}
