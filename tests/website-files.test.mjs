import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createBlackBoxServer } from '../src/server.mjs';
import { SCENARIOS } from '../public/showcase-scenarios.mjs';
import { canWave } from '../public/cat.mjs';

const publicDir = new URL('../public/', import.meta.url);
const read = name => readFileSync(new URL(name, publicDir), 'utf8');

test('every file the two pages use is served from this server with the right type', async () => {
  const root = mkdtempSync(join(tmpdir(), 'website-files-'));
  const { server } = createBlackBoxServer({ workspaceRoot: join(root, 'workspace'), dataFile: join(root, 'audit.jsonl') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const types = { css: 'text/css', mjs: 'application/javascript', js: 'application/javascript', svg: 'image/svg+xml', png: 'image/png', ttf: 'font/ttf' };
  try {
    const wanted = new Set();
    for (const page of ['index.html', 'showcase.html']) {
      for (const [, path] of read(page).matchAll(/<(?:script|link)[^>]*(?:src|href)="([^"]+)"/g)) wanted.add(path);
    }
    for (const name of readdirSync(publicDir)) {
      if (/\.m?js$/.test(name)) for (const [, path] of read(name).matchAll(/from '\.(\/[^']+)'/g)) wanted.add(path);
      if (name.endsWith('.css')) for (const [, path] of read(name).matchAll(/url\('([^']+)'\)/g)) wanted.add(path);
    }
    for (const path of ['/dashboard-model.mjs', '/cat.mjs', '/base.css', '/gatekeeper-cat.png']) assert.ok(wanted.has(path), `${path} is used`);
    for (const path of wanted) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, `GET ${path}`);
      assert.ok(response.headers.get('content-type').startsWith(types[path.split('.').at(-1)]), path);
      assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
      await response.arrayBuffer();
    }
    const cat = new DataView(await (await fetch(`${base}/gatekeeper-cat.png`)).arrayBuffer());
    // Fourteen frames of 52 by 50.
    assert.deepEqual([cat.getUint32(16), cat.getUint32(20)], [728, 50]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('pages need no inline code, and text from outside is never parsed as HTML', () => {
  for (const page of ['index.html', 'showcase.html']) {
    const html = read(page);
    assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=|<script(?![^>]*\ssrc=)/i, page);
  }
  for (const name of readdirSync(publicDir).filter(file => /\.m?js$/.test(file))) {
    assert.doesNotMatch(read(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, name);
  }
});

test('the dashboard starts with no result on screen and four pages in the menu', () => {
  const html = read('index.html');
  assert.deepEqual([...html.matchAll(/<a href="#(\w+)"><svg/g)].map(([, view]) => view), ['requests', 'activity', 'rules', 'try']);
  // Until the first check answers, no page is visible and nothing reads as zero or verified.
  assert.equal([...html.matchAll(/<section data-view="\w+"[^>]*\shidden>/g)].length, 4);
  assert.match(html, /id="failed" hidden/);
  assert.match(html, /id="away" role="alert" hidden/);
});

test('the filter buttons hold the width of their widest label, and nothing hidden makes the page taller', () => {
  assert.match(read('styles.css'), /#announcer \{ position: fixed;/);
  assert.match(read('styles.css'), /\.filters button::after \{[^}]*content: attr\(data-widest\);[^}]*font-weight: 700;/);
});

test('the cat’s styles and its script agree on when it waves, looks around and keeps still', () => {
  const css = read('base.css'), rules = css.split('\n').map(line => line.trim());
  const animated = rules.filter(rule => /^html.*\.cat.*\banimation:/.test(rule));
  assert.equal(css.split('\n').filter(line => /\banimation:/.test(line)).length, animated.length, 'nothing moves while paused');
  const moving = css.slice(css.indexOf('@media (prefers-reduced-motion: no-preference)'), css.indexOf('@media (prefers-reduced-motion: reduce)'));
  for (const rule of animated) {
    assert.match(rule, /^html:not\(\.cat-paused\) /);
    assert.ok(moving.includes(rule), 'nothing moves with reduced motion');
  }
  const waves = rules.find(rule => rule.includes('.cat.waving'));
  const moods = [...waves.matchAll(/data-mood=(\w+)/g)].map(([, mood]) => mood);
  assert.deepEqual(moods, ['calm', 'looking', 'watching']);
  for (const mood of ['waiting', 'approved', 'alarm', 'still', ...moods]) assert.equal(canWave({ mood, paused: false, reduced: false }), moods.includes(mood), mood);
  // The dashboard waits for a whole pass, so the two lengths have to match.
  const [, seconds] = /cat-look (\S+)s step-end infinite/.exec(css), [, ms] = /const LOOK = (\d+);/.exec(read('app.js'));
  assert.equal(seconds * 1000, Number(ms));
  // The right picture for the two moods that keep one, and an animation for each of the others.
  const picture = selector => Math.round(/background-position-x: ([\d.]+)%/.exec(rules.find(rule => rule.startsWith(selector)))[1] / 100 * 13);
  assert.equal(picture('.cat[data-mood=approved]'), 10);
  assert.equal(picture('.cat[data-mood=alarm]'), 11);
  assert.match(rules.find(rule => rule.startsWith('.cat {')), /padding: 0; border: 0;.* \/ 1400% 100%;/);
  assert.match(waves, /\{ animation: cat-wave 1\.6s step-end 1; \}$/);
  for (const [mood, name] of Object.entries({ calm: 'cat-rest', looking: 'cat-look', waiting: 'cat-watch', watching: 'cat-watch', approved: 'cat-wave' })) {
    assert.ok(animated.some(rule => !rule.includes('.waving') && rule.includes(`[data-mood=${mood}]`) && rule.includes(`animation: ${name} `)), mood);
  }
  // It can be clicked while it shows, and not while it is hidden.
  assert.doesNotMatch(css, /pointer-events/);
  assert.ok(rules.includes('.cat-hidden .cat { visibility: hidden; }'));
  for (const script of ['app.js', 'showcase.js']) assert.match(read(script), /^startCat\(\);$/m);
  // Every picture named in an animation is one of the fourteen.
  for (const [, value] of css.matchAll(/background-position-x: ([\d.]+)%?/g)) assert.ok(Math.abs(value / 100 * 13 - Math.round(value / 100 * 13)) < 1e-4, value);
});

test('the words beside the cat keep their room in the narrow menu, so the cat does not hop', () => {
  assert.match(read('styles.css'), /@media \(min-width: 821px\) and \(max-width: 1100px\) \{\s*\.say \{[^}]*min-height: 131px;/);
});

test('the cat is a named button on both pages, and only the case study has one that is always on watch', () => {
  assert.match(read('index.html'), /<button type="button" class="cat" id="cat" data-mood="still" aria-label="[^"]+">/);
  assert.match(read('showcase.html'), /<button type="button" class="cat" data-mood="watching" aria-label="[^"]+">/);
  assert.doesNotMatch(read('dashboard-model.mjs'), /'watching'/);
});

test('the case study lists all six cases as links that work without JavaScript', () => {
  const html = read('showcase.html');
  const list = html.slice(html.indexOf('id="case-picker"'), html.indexOf('</ul>'));
  assert.deepEqual([...list.matchAll(/href="\/showcase\?case=([\w-]+)&amp;step=1" data-case="([\w-]+)"/g)].map(([, a, b]) => [a, b]), SCENARIOS.map(({ id }) => [id, id]));
  for (const { title } of SCENARIOS) assert.ok(list.includes(`<b>${title}</b>`), title);
  assert.equal([...html.matchAll(/Step \d of \d/g)].length, 1);
  assert.match(html, /href="\/"/);
});
