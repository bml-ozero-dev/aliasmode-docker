import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../remote-download-client.js', import.meta.url), 'utf8');
const api = 'https://remote.test/session/bridge';
const key = 'account-remote-downloads:' + api;

class Events {
  listeners = new Map();

  addEventListener(name, callback) { this.listeners.set(name, callback); }
  emit(name, event) { this.listeners.get(name)?.(event); }
}

class Element extends Events {
  children = [];
  dataset = {};
  style = {};

  constructor(tag) {
    super();
    this.tag = tag;
  }

  setAttribute() {}
  set textContent(value) { this.children = []; }
  append(...children) { this.children.push(...children); }
  insertBefore(child, reference) {
    const current = this.children.indexOf(child);
    if (current >= 0) this.children.splice(current, 1);
    const position = reference ? this.children.indexOf(reference) : this.children.length;
    this.children.splice(position, 0, child);
  }
}

function file(seq, id = String(seq)) {
  return {id, seq, name:`文件 ${id}.xlsx`, size:12, completedAt:0};
}

function openPage(storage = new Map(), {sse = true, snapshot} = {}) {
  const toolbar = new Element('header');
  const body = new Element('body');
  const events = new Events();
  const timers = new Map();
  let timerId = 0, poll;
  const context = {
    api, toolbar,
    EventSource: sse ? class { constructor() { return events; } } : undefined,
    window:new Events(),
    document:Object.assign(new Events(), {body, createElement:tag => new Element(tag)}),
    sessionStorage:{getItem:name => storage.get(name) ?? null, setItem:(name, value) => storage.set(name, value)},
    AbortController,
    fetch:async () => ({ok:true, json:async () => snapshot?.() ?? {epoch:'first', files:[]}}),
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, {callback, delay}); return id; },
    clearTimeout:id => timers.delete(id),
    setInterval(callback) { poll = callback; return ++timerId; },
    clearInterval() { poll = undefined; }
  };
  runInNewContext(source + '\naccountRemoteDownloads(api, toolbar, () => {});', context);
  return {
    state:() => JSON.parse(storage.get(key)),
    timer(delay) {
      const [id, timer] = [...timers.entries()].find(([, value]) => value.delay === delay);
      timers.delete(id);
      timer.callback();
    },
    init:(epoch, files) => events.emit('init', {data:JSON.stringify({epoch, files})}),
    complete:(epoch, file) => events.emit('download-completed', {data:JSON.stringify({epoch, file})}),
    frames:() => body.children.filter(child => child.tag === 'iframe').map(child => child.src),
    links() {
      const [button, panel] = toolbar.children[0].children;
      button.emit('click');
      return panel.children[0].children.map(row => row.children.at(-1).href);
    },
    poll:() => poll()
  };
}

const download = id => api + '/download?id=' + id;

test('a new tab persists the init baseline and offers historical files for manual download', () => {
  const storage = new Map();
  const page = openPage(storage);
  const history = [file(15), file(0), file(1)];
  page.init('first', history);
  assert.deepEqual(page.frames(), []);
  assert.deepEqual(page.state(), {epoch:'first', lastSeenSeq:15, triggered:[]});

  const refreshed = openPage(storage);
  refreshed.init('first', history);
  assert.deepEqual(refreshed.frames(), []);
  assert.deepEqual(refreshed.links(), [download(15), download(1), download(0)]);
});

test('incremental events and same-epoch reconnect snapshots auto-download only unseen files', () => {
  const storage = new Map();
  const page = openPage(storage);
  page.init('first', [file(15)]);
  page.complete('first', file(16));
  assert.deepEqual(page.frames(), [download(16)]);
  page.init('first', [file(15), file(16), file(17)]);
  page.complete('first', file(17));
  page.timer(350);
  assert.deepEqual(page.frames(), [download(16), download(17)]);
  assert.deepEqual(page.state(), {epoch:'first', lastSeenSeq:17, triggered:['16', '17']});

  const refreshed = openPage(storage);
  refreshed.init('first', [file(15), file(16), file(17)]);
  assert.deepEqual(refreshed.frames(), []);
  refreshed.complete('first', file(18));
  assert.deepEqual(refreshed.frames(), [download(18)]);
});

test('fallback polling establishes its own baseline and launches later files', async () => {
  let files = [file(15)];
  const page = openPage(new Map(), {sse:false, snapshot:() => ({epoch:'first', files})});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(page.frames(), []);
  assert.deepEqual(page.state(), {epoch:'first', lastSeenSeq:15, triggered:[]});
  files = [...files, file(16)];
  await page.poll();
  assert.deepEqual(page.frames(), [download(16)]);
});

test('new epochs handle an empty baseline, an init after restart and a completion before init', () => {
  const page = openPage();
  page.init('first', []);
  assert.deepEqual(page.state(), {epoch:'first', lastSeenSeq:0, triggered:[]});
  page.init('second', [file(5, 'already-complete')]);
  assert.deepEqual(page.state(), {epoch:'second', lastSeenSeq:5, triggered:[]});
  assert.deepEqual(page.frames(), []);
  page.complete('third', file(1, 'first-event'));
  assert.deepEqual(page.frames(), [download('first-event')]);
  assert.deepEqual(page.state(), {epoch:'third', lastSeenSeq:1, triggered:['first-event']});
});
