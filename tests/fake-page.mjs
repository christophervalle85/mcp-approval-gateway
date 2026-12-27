/*
 * Just enough of a browser to run the real dashboard script under node --test: the
 * elements of index.html, a clock the test moves by hand, and a gateway it controls.
 * There are no styles. Layout is one 10px line for each visible element, or as many as
 * a test gives it, which is enough to notice when something above a card or its buttons changes.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/<noscript>.*?<\/noscript>/gs, '');
const LINE = 10, VOID = new Set(['meta', 'link', 'input', 'path', 'br']);
const camel = name => name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());
const dashed = name => name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
const size = nodes => nodes.reduce((sum, node) => sum + node.lines() * LINE, 0);
const lengthOf = shown => size(shown) + shown.reduce((sum, node) => sum + node.room, 0);
let page;

class Text {
  constructor(data) { this.value = String(data); }
  get data() { return this.value; }
  set data(value) { this.value = String(value); page.writes.push(this); }
  get textContent() { return this.value; }
  remove() { this.parentNode?.take(this); }
}

class Element {
  constructor(tag) { Object.assign(this, { tag, childNodes: [], attributes: new Map(), listeners: {}, style: {}, parentNode: null, lines: () => 1 }); }

  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) {
    if (this.getAttribute(name) === String(value)) return;
    this.attributes.set(name, String(value));
    page.writes.push(this);
  }
  removeAttribute(name) { if (this.attributes.delete(name)) page.writes.push(this); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get dataset() {
    return new Proxy({}, {
      get: (_, name) => this.getAttribute(`data-${dashed(name)}`) ?? undefined,
      set: (_, name, value) => { this.setAttribute(`data-${dashed(name)}`, value); return true; }
    });
  }
  get classList() {
    const names = new Set(this.className.split(/\s+/).filter(Boolean));
    return {
      contains: name => names.has(name),
      add: name => { this.className = [...names.add(name)].join(' '); },
      remove: name => { names.delete(name); this.className = [...names].join(' '); },
      toggle: (name, on = !names.has(name)) => { if (on) names.add(name); else names.delete(name); this.className = [...names].join(' '); }
    };
  }

  get children() { return this.childNodes.filter(node => node instanceof Element); }
  get tBodies() { return this.children.filter(({ tag }) => tag === 'tbody'); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' ? [] : [value])); }
  take(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; page.writes.push(this); }
  insertBefore(node, before) {
    const child = typeof node === 'object' ? node : new Text(node);
    child.remove();
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    page.writes.push(this);
  }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  replaceChildren(...nodes) { while (this.childNodes.length) this.take(this.childNodes[0]); this.append(...nodes); }
  remove() { this.parentNode?.take(this); }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  get isConnected() { return page.document.documentElement.contains(this); }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }

  matches(selector) { return selector.split(',').some(part => matchPath(this, part.trim().replace(/\s*>\s*/g, ' >').split(' '))); }
  closest(selector) { for (let at = this; at; at = at.parentNode) if (at.matches(selector)) return at; return null; }
  querySelectorAll(selector) { return this.descendants().filter(node => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  get visible() {
    for (let at = this; at; at = at.parentNode) if (at.hidden || at.classList.contains('off') || (at.tag === 'dialog' && !at.open)) return false;
    return this.isConnected;
  }
  getClientRects() { return this.visible ? [this.getBoundingClientRect()] : []; }
  getBoundingClientRect() {
    if (!this.visible) return { top: 0, bottom: 0, left: 0, height: 0 };
    if (this.tag === 'nav' && page.menu) return { top: page.height - page.menu, bottom: page.height, left: 0, height: page.menu };
    const shown = page.document.documentElement.descendants().filter(node => node.visible);
    // As in a browser, measuring a page that got shorter first scrolls it back to its new end.
    if (page.ends) page.scrollY = Math.min(page.scrollY, Math.max(0, lengthOf(shown) - page.height));
    const top = size(shown.slice(0, shown.indexOf(this))) - page.scrollY, height = size(shown.filter(node => this.contains(node))) + this.room;
    return { top, bottom: top + height, left: 0, height };
  }
  /** Empty space held at the end by a minimum height. Only the last thing on the page may hold any. */
  get room() {
    const less = page.ends && /^calc\(100vh - (-?\d+)px\)$/.exec(this.style.minHeight)?.[1], held = less ? page.height - less : 0;
    return held && this.visible ? Math.max(0, held - size([this, ...this.descendants()].filter(node => node.visible))) : 0;
  }
  get scrollHeight() { return lengthOf(this.descendants().filter(node => node.visible)); }
  get offsetHeight() { return this.getBoundingClientRect().height; }
  scrollIntoView() { page.scrollTo(page.scrollY + this.getBoundingClientRect().top); }

  focus() { if (this.visible) page.document.activeElement = this; }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  dispatch(type, event = {}) {
    Object.assign(event, { target: this, timeStamp: page.now, preventDefault() { this.stopped = true; } });
    for (let at = this; at; at = at.parentNode) for (const listener of at.listeners[type] ?? []) listener(event);
    if (type === 'click' && !event.stopped && this.hash) page.go(this.hash);
  }
  showModal() { this.open = true; }
  close() { if (this.open) { this.open = false; this.dispatch('close'); } }
}
for (const [property, name] of [['id', 'id'], ['className', 'class']]) Object.defineProperty(Element.prototype, property, {
  get() { return this.getAttribute(name) ?? ''; }, set(value) { this.setAttribute(name, value); }
});

function matchPath(node, path) {
  const last = path.at(-1), direct = last.startsWith('>'), rest = path.slice(0, -1);
  if (!matchOne(node, last.replace('>', ''))) return false;
  if (!rest.length) return true;
  for (let at = node.parentNode; at; at = at.parentNode) {
    if (matchPath(at, rest)) return true;
    if (direct) return false;
  }
  return false;
}
function matchOne(node, compound) {
  return [...compound.matchAll(/:not\((.+?)\)|(:hover)|\[([\w-]+)(?:=([\w-]+))?\]|([.#]?)([\w-]+)/g)].every(([, not, hover, name, value, kind, word]) => {
    if (not) return !matchOne(node, not);
    if (hover) return page.hovered ? node.contains(page.hovered) : false;
    if (name) return value === undefined ? node.attributes.has(name) : node.getAttribute(name) === value;
    return kind === '.' ? node.classList.contains(word) : kind === '#' ? node.id === word : node.tag === word;
  });
}
function parse(source) {
  const root = new Element('document');
  let at = root;
  for (const [, end, tag, names = '', closed, words] of source.matchAll(/<(\/)?([a-z]\w*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/)?>|([^<]+)/gi)) {
    if (words !== undefined) { at.append(words); continue; }
    if (end) { at = at.parentNode; continue; }
    const node = new Element(tag);
    for (const [, name, value = ''] of names.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, value);
    if (tag === 'a' && node.getAttribute('href').startsWith('#')) node.hash = node.getAttribute('href');
    if (tag === 'textarea') node.value = '';
    at.append(node);
    if (!closed && !VOID.has(tag)) at = node;
  }
  return root.children[0];
}

const realImmediate = setImmediate, RealDate = Date;
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => realImmediate(resolve)); };
let opened = 0;

/**
 * Open the dashboard. gateway(path, body) returns { status, body }, or throws for a broken
 * connection, or returns 'hang' to never answer. body may be a string that isn't JSON.
 * menu is the height of a menu fixed to the bottom of the window, as on phones.
 * kept is what an earlier visit in the same tab left behind.
 * ends makes the page end after its last element, so it can only scroll that far.
 * A test that expects an error in the console sets page.expected to a pattern for each.
 */
export async function openPage(t, gateway, { hash = '', height = 100000, menu = 0, ends = false, kept = null, start = Date.parse('2026-12-26T10:00:00.000Z') } = {}) {
  const timers = new Map(), saved = [], windowListeners = {};
  let timerId = 0;
  const later = (task, ms = 0, every) => { timers.set(++timerId, { task, at: page.now + ms, every }); return timerId; };
  page = {
    motion: { matches: false }, kept, now: 1000, scrollY: 0, hovered: null, writes: [], calls: [], errors: [], expected: [], height, menu, ends,
    time: () => start + page.now,
    scrollTo(y) { page.scrollY = Math.max(0, y); },
    /** Move the clock, running each timer in its turn. */
    async advance(ms) {
      const end = page.now + ms;
      for (;;) {
        const [id, next] = [...timers].sort(([, a], [, b]) => a.at - b.at)[0] ?? [];
        if (!next || next.at > end) break;
        page.now = Math.max(page.now, next.at);
        if (next.every) next.at += next.every; else timers.delete(id);
        next.task();
        await settle();
      }
      page.now = end;
      await settle();
    },
    async click(node, { detail = 1 } = {}) {
      assert.ok(node?.visible, 'Clicked something that is not on screen');
      if (detail) for (const listener of windowListeners.pointerdown ?? []) listener({ timeStamp: page.now });
      node.dispatch('click', { detail });
      await settle();
    },
    /** Go to another page. What was kept for the tab stays in page.kept. */
    leave() { for (const listener of windowListeners.pagehide ?? []) listener({}); },
    resize() { for (const listener of windowListeners.resize ?? []) listener({}); },
    go(target) {
      if (page.location.hash === target) return;
      page.location.hash = target;
      for (const listener of windowListeners.hashchange ?? []) listener({});
    },
    $: selector => page.document.documentElement.querySelector(selector),
    $$: selector => page.document.documentElement.querySelectorAll(selector),
    shown: selector => page.$$(selector).filter(node => node.visible),
    /** What a person can read in the main part of the page. */
    text(node = page.$('main')) {
      return node.childNodes.map(child => child instanceof Text ? child.data : child.visible ? page.text(child) : '').join(' ').replace(/\s+/g, ' ').trim();
    },
    posts: () => page.calls.filter(({ body }) => body !== undefined)
  };
  const root = parse(html), body = root.querySelector('body');
  page.location = { hash };
  page.document = {
    title: '', body, documentElement: root, activeElement: body,
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: data => new Text(data),
    getElementById: id => root.querySelector(`#${id}`), querySelector: selector => root.querySelector(selector), querySelectorAll: selector => root.querySelectorAll(selector)
  };
  const listen = (type, listener) => (windowListeners[type] ??= []).push(listener);
  const globals = {
    document: page.document, location: page.location, addEventListener: listen, window: { addEventListener: listen },
    innerHeight: height, scrollTo: (_, y) => page.scrollTo(y), scrollBy: ({ top }) => page.scrollTo(page.scrollY + top),
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, focusNode: null }), localStorage: { getItem: () => '', setItem() {} }, sessionStorage: { getItem: () => page.kept, setItem(_, value) { page.kept = value; } }, matchMedia: () => page.motion,
    performance: { now: () => page.now },
    getComputedStyle: node => ({ position: node.tag === 'nav' && menu ? 'fixed' : 'static' }),
    Date: class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [page.time()])); }
      static now() { return page.time(); }
    },
    setTimeout: later, clearTimeout: id => timers.delete(id), setInterval: (task, ms) => later(task, ms, ms),
    AbortSignal: { timeout: ms => { const control = new AbortController(); later(() => control.abort(Object.assign(new Error('Timed out'), { name: 'TimeoutError' })), ms); return control.signal; } },
    async fetch(path, { body, signal } = {}) {
      page.calls.push({ path, body: body && JSON.parse(body), at: page.now });
      const reply = await gateway(path, body && JSON.parse(body));
      if (reply === 'hang') return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      return { ok: reply.status < 400, status: reply.status, text: async () => typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body) };
    }
  };
  Object.defineProperty(globals, 'scrollY', { enumerable: true, get: () => page.scrollY });
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(globals))) {
    saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    Object.defineProperty(globalThis, name, { ...descriptor, configurable: true });
  }
  const { error } = console, { errors } = page, opening = page;
  console.error = problem => errors.push(problem);
  t.after(() => {
    console.error = error;
    for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    assert.equal(errors.length, opening.expected.length, `Errors in the console: ${errors.map(String).join('; ') || 'none'}`);
    opening.expected.forEach((pattern, i) => assert.match(String(errors[i]), pattern));
  });
  // A new address each time, so every test gets its own copy of the script.
  await import(new URL(`../public/app.js?opened=${++opened}`, import.meta.url).href);
  await settle();
  return page;
}
