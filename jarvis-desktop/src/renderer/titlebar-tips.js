// Title-bar icon buttons: each button carries a name and a one-line description, shown as a HUD-style
// hover card (the native title tooltip is too slow and plain). Code elsewhere calls describe() when a
// button's state changes; it never sets textContent, so the inline SVG icons stay in place.

/** Set a button's hover-card text and its accessible name. Uses setAttribute only (test doubles have no dataset). */
export function describe(button, name, tip, label = name) {
  button.setAttribute('data-name', name);
  button.setAttribute('data-tip', tip);
  button.setAttribute('aria-label', label);
}

/** One shared card element, positioned under whichever title-bar button is hovered or focused. */
export function startTitlebarTips(root = document) {
  const card = document.createElement('div');
  card.id = 'tb-tip';
  card.setAttribute('role', 'tooltip');
  const nameEl = document.createElement('b');
  const tipEl = document.createElement('span');
  card.append(nameEl, tipEl);
  document.body.append(card);
  let timer = 0;

  const hide = () => { clearTimeout(timer); card.classList.remove('show'); };
  const show = (button) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      nameEl.textContent = button.getAttribute('data-name') || '';
      tipEl.textContent = button.getAttribute('data-tip') || '';
      const r = button.getBoundingClientRect();
      card.style.top = `${Math.round(r.bottom + 8)}px`;
      card.style.left = '0px';
      const w = card.offsetWidth;
      card.style.left = `${Math.round(Math.max(6, Math.min(window.innerWidth - w - 6, r.left + r.width / 2 - w / 2)))}px`;
      card.classList.add('show');
    }, 250);
  };
  const target = (e) => e.target.closest?.('.titlebar-btn[data-tip]');
  root.addEventListener('mouseover', (e) => { const b = target(e); if (b && !b.contains(e.relatedTarget)) show(b); });
  root.addEventListener('mouseout', (e) => { const b = target(e); if (b && !b.contains(e.relatedTarget)) hide(); });
  root.addEventListener('focusin', (e) => { const b = target(e); if (b) show(b); });
  root.addEventListener('focusout', hide);
  root.addEventListener('click', (e) => { if (target(e)) { hide(); setTimeout(() => { const b = target(e); if (b?.matches(':hover')) show(b); }, 0); } });
}
