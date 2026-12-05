// Small DOM helpers shared by the settings sections. User text is only ever set with textContent or value.

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'value') node.value = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.filter(Boolean));
  return node;
}

export function svg(inner) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'ico');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = inner; // fixed icon strings in the code, never user text
  return s;
}

export function row(label, field, hint) {
  const f = el('div', { class: 'set-field' }, field);
  if (hint) f.append(el('div', { class: 'set-hint', text: hint }));
  return el('div', { class: 'set-row' }, el('label', { text: label }), f);
}

export function gb(bytes) {
  return `${(bytes / 1024 ** 3).toFixed(bytes < 1024 ** 3 ? 2 : 1)} GB`;
}

/** A save-status line: flash('Saved') shows it for a moment; flash(text, true) shows an error. */
export function makeStatus() {
  const node = el('span', { class: 'set-status', role: 'status', 'aria-live': 'polite' });
  let timer = 0;
  const flash = (text, bad = false) => {
    node.textContent = text;
    node.classList.toggle('bad', bad);
    node.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => node.classList.remove('show'), bad ? 5000 : 2200);
  };
  return { node, flash };
}
