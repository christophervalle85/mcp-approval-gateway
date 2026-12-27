/*
 * The cat's Pause and Hide buttons, and its wave when it is clicked. The choice
 * is kept in this browser and shared by the dashboard and the case study.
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

/** Only when nothing needs attention. While a request waits or a check failed, a click changes nothing. */
const WAVES = ['calm', 'looking', 'watching'];
export const canWave = ({ mood, paused, reduced }) => WAVES.includes(mood) && !paused && !reduced;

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
  const cat = document.querySelector('.cat'), motion = matchMedia('(prefers-reduced-motion: reduce)');
  // A click halfway through a wave finds the class already there, so the wave just goes on.
  cat.addEventListener('click', () => {
    if (canWave({ mood: cat.dataset.mood, paused: choice.paused, reduced: motion.matches })) cat.classList.add('waving');
  });
  // Cancelled when a new mood, Pause or reduced motion takes over: the wave is dropped, not resumed later.
  for (const over of ['animationend', 'animationcancel']) cat.addEventListener(over, event => {
    if (event.animationName === 'cat-wave') cat.classList.remove('waving');
  });
  window.addEventListener('storage', event => {
    if (event.key === KEY) { choice = readChoice(event.newValue); show(); }
  });
  show();
}
