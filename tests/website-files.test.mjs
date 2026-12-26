import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createBlackBoxServer } from '../src/server.mjs';
import { SCENARIOS } from '../public/showcase-scenarios.mjs';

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
    // Twelve frames of 52 by 50.
    assert.deepEqual([cat.getUint32(16), cat.getUint32(20)], [624, 50]);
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

test('the case study lists all six cases as links that work without JavaScript', () => {
  const html = read('showcase.html');
  const list = html.slice(html.indexOf('id="case-picker"'), html.indexOf('</ul>'));
  assert.deepEqual([...list.matchAll(/href="\/showcase\?case=([\w-]+)&amp;step=1" data-case="([\w-]+)"/g)].map(([, a, b]) => [a, b]), SCENARIOS.map(({ id }) => [id, id]));
  for (const { title } of SCENARIOS) assert.ok(list.includes(`<b>${title}</b>`), title);
  assert.equal([...html.matchAll(/Step \d of \d/g)].length, 1);
  assert.match(html, /href="\/"/);
});
