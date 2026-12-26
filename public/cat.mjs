/*
 * The cat's Pause and Hide buttons. The choice is kept in this browser and
 * shared by the dashboard and the case study.
 */
const KEY = 'gateway-cat';

export function readChoice(saved) {
  const parts = String(saved ?? '').split(' ');
  return { paused: parts.includes('paused'), hidden: parts.includes('hidden') };
}
export const writeChoice = ({ paused, hidden }) => [paused && 'paused', hidden && 'hidden'].filter(Boolean).join(' ');
export const labelsFor = ({ paused, hidden }) => ({
  pause: paused ? 'Play' : 'Pause', hide: hidden ? 'Show the cat' : 'Hide'
});

export function startCat() {
  // Storage can be switched off; the buttons then work until the page is closed.
  const load = () => { try { return localStorage.getItem(KEY); } catch { return ''; } };
  const save = value => { try { localStorage.setItem(KEY, value); } catch { /* not remembered */ } };
  let choice = readChoice(load());
  const show = () => {
    document.documentElement.classList.toggle('cat-paused', choice.paused);
    document.documentElement.classList.toggle('cat-hidden', choice.hidden);
    const labels = labelsFor(choice);
    for (const button of document.querySelectorAll('[data-cat]')) {
      const { cat } = button.dataset;
      button.textContent = labels[cat];
      button.setAttribute('aria-label', cat === 'hide' && choice.hidden ? labels.hide : `${labels[cat]} the cat`);
    }
  };
  for (const button of document.querySelectorAll('[data-cat]')) button.addEventListener('click', () => {
    choice = button.dataset.cat === 'pause' ? { ...choice, paused: !choice.paused } : { ...choice, hidden: !choice.hidden };
    save(writeChoice(choice));
    show();
  });
  window.addEventListener('storage', event => {
    if (event.key === KEY) { choice = readChoice(event.newValue); show(); }
  });
  show();
}
