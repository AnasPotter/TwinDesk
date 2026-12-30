// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Phone Files (shared/ui-pfiles.js) with a folder of a thousand files: choosing, All, Done, Save and the first Delete make
// no row again and touch only the rows they change; a refresh keeps the rows' heights. And UI.clock (shared/ui-hub.js):
// the same words as the system's own, in every language and across time zones, from a formatter or two and not one per date.
// Work is counted, not timed. Run with: node shared/test/pfiles-rows.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const count = { rows: 0, formatters: 0, classes: 0 };
class Node {
  constructor(tag, opts = {}, children = []) {
    const { class: cls = '', text = '', attrs = {}, ...rest } = opts;
    Object.assign(this, { tag, children: [], attrs: { ...attrs }, style: {}, dataset: {}, hidden: false, disabled: false, checked: false, value: '', height: 54, on: {} }, rest);
    this.classes = new Set(cls.split(' ').filter(Boolean));
    this.textContent = text;
    this.classList = {
      add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c), contains: (c) => this.classes.has(c),
      toggle: (c, on = !this.classes.has(c)) => { count.classes++; this.classes[on ? 'add' : 'delete'](c); return on; },
    };
    this.append(...children.filter(Boolean));
  }
  append(...l) { this.children.push(...l); }
  prepend(...l) { this.children.unshift(...l); }
  replaceChildren(...l) { this.children = l; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, fn) { this.on[t] = fn; }
  querySelector() { return new Node('x'); }
  getBoundingClientRect() { return { height: this.height }; }
  focus() {} select() {} setSelectionRange() {}
}
const el = (...a) => new Node(...a);

const context = vm.createContext({ navigator: { platform: 'Win32' }, setTimeout() {}, getComputedStyle: () => ({ paddingTop: '8px', paddingBottom: '8px' }), counted: count });
context.window = context;
context.document = { addEventListener() {} };
const asked = [];
const answers = {};
let tab;
context.UI = { tab: (d) => { tab = d; }, api: { hub() {} }, state: {} };
vm.runInContext(src('ui-hub.js'), context);
// Date's own toLocale…String makes a formatter each time.
vm.runInContext(`{
  const Real = Intl.DateTimeFormat;
  Intl.DateTimeFormat = function (...a) { counted.formatters++; return new Real(...a); };
  for (const k of ['toLocaleTimeString', 'toLocaleDateString', 'toLocaleString']) { const own = Date.prototype[k]; Date.prototype['own_' + k] = own; Date.prototype[k] = function (...a) { counted.formatters++; return own.apply(this, a); }; }
}`, context);
const button = (text, onclick) => el('button', { text, onclick });
Object.assign(context.UI, {
  el, button, icon: () => el('svg'), glassIcon() {}, btnIcon() {}, gearButton: (f) => button('', f), switch: () => Object.assign(el('input'), { set() {} }),
  card: (title, kids) => el('div', { class: 'card' }, kids), saveFolderRow: () => Object.assign(el('div'), { update() {} }),
  row: (label, hint, controls = [], o = {}) => { count.rows++; return Object.assign(el('div', { class: 'row' }, controls), { label: el('span', { text: label }), hint: el('span', { text: hint }), setHint() {}, onClick: o.onClick }); },
  hubTop: () => ({ el: el('div'), render() {} }), hubAsk: (m) => asked.push(m), hubOn: (t, fn) => { answers[t] = fn; }, onShown() {}, onDeviceChange() {},
  dragOut() {}, fill: () => 'PC', receivedName: () => 'Downloads', bytes: String, hubReady: () => true, onBle: () => false,
});
vm.runInContext(src('ui-pfiles.js'), context);

// ---- the rows ----
const N = 1100; // over ui-pfiles.js MANY
const body = el('div');
tab.build(body, el('div'));
const all = (n, c) => n.children.flatMap((k) => (k instanceof Node ? [...(k.classes.has(c) ? [k] : []), ...all(k, c)] : []));
const files = Array.from({ length: N }, (_, i) => ({ name: `IMG_${String(i).padStart(4, '0')}.jpg`, dir: false, size: 1, at: Date.UTC(2020, 0, 1) + i * 5400000 }));
const answer = (items) => answers['fs.list']({ path: '', items });
const rows = () => all(body, 'hub-fs-row');
const check = (r) => r.children.find((c) => c.classes.has('hub-fs-check'));
const chosen = () => rows().filter((r) => r.classes.has('chosen')).length;
const bar = all(body, 'hub-fs-sel')[0];
const [, , save, , del, everything, done] = bar.children;
// fn makes no row again, and changes a class on at most `most` things.
const inPlace = (what, most, fn) => {
  const was = rows();
  Object.assign(count, { rows: 0, classes: 0 });
  fn();
  assert.strictEqual(count.rows, 0, `${what}: ${count.rows} rows made again`);
  assert.ok(rows().every((r, i) => r === was[i]), `${what}: the same rows`);
  assert.ok(count.classes <= most, `${what}: ${count.classes} classes changed`);
  for (const r of rows()) assert.strictEqual(check(r).checked, r.classes.has('chosen'), `${what}: tick and colour agree`);
};
const tick = (i, shiftKey = false) => { const c = check(rows()[i]); c.checked = !c.checked; c.onclick({ shiftKey }); };

count.formatters = 0;
answer(files);
assert.strictEqual(rows().length, N);
assert.ok(count.formatters <= 4, `${count.formatters} formatters for ${N} dates`);
inPlace('a tick', 3, () => tick(5));
assert.strictEqual(chosen(), 1);
assert.strictEqual(bar.hidden, false);
inPlace('Shift', 12, () => tick(15, true));
assert.strictEqual(chosen(), 11);
inPlace('a click on the row', 3, () => rows()[15].onClick({}));
assert.strictEqual(chosen(), 10);
inPlace('All', N, () => everything.onclick());
assert.strictEqual(chosen(), N);
inPlace('Delete, once', 3, () => del.onclick());
assert.ok(del.classes.has('danger') && !asked.some((m) => m.a === 'delete'), 'it asks once more');
inPlace('Done', N + 2, () => done.onclick());
assert.strictEqual(chosen(), 0);
assert.ok(bar.hidden && !del.classes.has('danger'));
tick(3);
inPlace('Save', 3, () => save.onclick());
assert.strictEqual(chosen(), 0);
assert.deepStrictEqual([...asked[asked.length - 1].paths], ['IMG_0003.jpg']);

// Refreshed: what's still there stays chosen, and a row seen higher than the stylesheet's guess keeps its height while out of sight.
tick(8); tick(9);
rows()[20].height = 71;
answer(files.filter((_, i) => i !== 9));
assert.deepStrictEqual(rows().filter((r) => check(r).checked).map((r) => r.label.textContent), ['IMG_0008.jpg']);
assert.strictEqual(rows()[19].style.containIntrinsicHeight, 'auto 55px', 'without its padding');
assert.strictEqual(rows()[18].style.containIntrinsicHeight, 'auto 38px');
inPlace('a tick after a refresh', 3, () => tick(9));
del.onclick(); del.onclick();
assert.deepStrictEqual([...asked[asked.length - 1].paths], ['IMG_0008.jpg', 'IMG_0010.jpg']);
assert.strictEqual(rows()[7].attrs['aria-label'], 'IMG_0007.jpg', 'a row out of sight has a name');
assert.match(src('phonehub.css'), /\.hub-fs-many > \.hub-fs-row \{[^}]*content-visibility: auto; contain-intrinsic-size: auto 38px/);
assert.strictEqual(src('phonehub.css').split('content-visibility').length, 2, 'only there');
assert.strictEqual(all(body, 'hub-fs-many').length, 1);
// Not in an ordinary folder: a screen reader finds all of every row, and a tick is still in place.
answer(files.slice(0, 1000));
assert.strictEqual(all(body, 'hub-fs-many').length, 0);
assert.ok(rows().every((r) => !r.attrs.role && !r.style.containIntrinsicHeight));
inPlace('a tick in 1,000', 3, () => tick(5));

// ---- UI.clock ----
const tz = process.env.TZ;
const langs = fs.readdirSync(path.join(__dirname, '../lang')).filter((f) => /^[a-z]{2}(-[A-Z]{2})?\.js$/.test(f)).map((f) => f.slice(0, -3));
assert.ok(langs.length >= 19, langs.join());
context.langs = [...langs, undefined];
// Summer time both ways, a half and a three-quarter hour, both ends of the calendar. The zone changes while the formatters live.
let compared = 0;
for (const zone of ['Asia/Riyadh', 'America/New_York', 'Europe/London', 'Asia/Kathmandu', 'America/St_Johns', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC']) {
  process.env.TZ = zone;
  compared += vm.runInContext(`(() => {
    const now = new Date(), y = now.getFullYear(), H = 3600000, times = [0, 1, NaN];
    for (let h = 0; h < 24 * 8; h += 7) times.push(now - h * H);
    for (let m = 0; m < 12; m++) for (const d of [1, 28]) for (const h of [0, 23]) for (const year of [y, 1999]) times.push(+new Date(year, m, d, h, 30));
    let n = 0;
    for (const l of langs) {
      window.I18n = l && { locale: l, t: (s) => s };
      for (const t of times) {
        const d = new Date(t), near = d.toDateString() === now.toDateString();
        const want = near ? d.own_toLocaleTimeString(l, { hour: 'numeric', minute: '2-digit' }) : now - d < 6 * 86400000 ? d.own_toLocaleDateString(l, { weekday: 'short' })
          : d.own_toLocaleDateString(l, { day: 'numeric', month: 'short', year: d.getFullYear() === y ? undefined : 'numeric' });
        const got = UI.clock(t);
        if (got !== want) throw new Error([l, '${zone}', t, got, want].join(' | '));
        n++;
      }
    }
    return n;
  })()`, context);
}
if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
assert.ok(compared > 15000, `${compared} compared`);
console.log(`pfiles-rows: ok (${compared} dates in ${langs.length} languages)`);
