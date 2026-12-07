function accountRemoteDownloads(api, toolbar, status) {
  const store = 'account-remote-downloads:' + api;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(store)); } catch {}
  const triggered = new Set(Array.isArray(saved?.triggered) ? saved.triggered : []);
  let epoch = saved?.epoch, lastSeenSeq = saved?.lastSeenSeq || 0;
  const files = new Map(), unread = new Set(), queued = new Set(), pending = [];
  const url = file => api + '/download?id=' + encodeURIComponent(file.id);
  const date = new Intl.DateTimeFormat(undefined, {dateStyle:'short', timeStyle:'short'});
  let queueTimer, pollTimer, fallbackTimer, polling = false, revision = 0;

  const container = document.createElement('div');
  const button = document.createElement('button');
  const count = document.createElement('span');
  const panel = document.createElement('div');
  const list = document.createElement('div');
  container.style.position = 'relative';
  button.type = 'button';
  button.textContent = '下载';
  button.title = '下载记录';
  button.setAttribute('aria-controls', 'trial-download-panel');
  button.setAttribute('aria-expanded', 'false');
  count.hidden = true;
  Object.assign(count.style, {marginLeft:'5px',padding:'1px 5px',borderRadius:'8px',background:'#2259a8',color:'#fff'});
  button.append(count);
  panel.id = 'trial-download-panel';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '下载记录');
  panel.hidden = true;
  Object.assign(panel.style, {position:'fixed',top:'48px',right:'12px',width:'min(360px, calc(100vw - 24px))',
    boxSizing:'border-box',maxHeight:'min(420px, calc(100vh - 60px))',overflow:'auto',zIndex:100001,background:'#fff',
    border:'1px solid #c7cdd5',borderRadius:'6px',padding:'10px 12px',boxShadow:'0 6px 20px #20253026'});
  panel.append(list);
  container.append(button, panel);
  toolbar.append(container);

  function sizeLabel(size) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
    return (unit ? size.toFixed(1) : size) + ' ' + units[unit];
  }

  function render() {
    count.hidden = !unread.size;
    count.textContent = unread.size;
    if (panel.hidden) return;
    const rows = [...files.values()].sort((a,b) => b.seq-a.seq || b.completedAt-a.completedAt);
    if (!rows.length) { list.textContent = '暂无远程下载文件'; return; }
    // Reuse links so arrivals and refreshes do not move keyboard focus.
    const existing = new Map([...list.children].map(row => [row.dataset.id, row]));
    for (const row of rows) {
      if (existing.has(row.id)) continue;
      const item = document.createElement('div'), details = document.createElement('div');
      const name = document.createElement('div'), meta = document.createElement('small');
      const link = document.createElement('a');
      item.dataset.id = row.id;
      Object.assign(item.style, {display:'flex',alignItems:'center',justifyContent:'space-between',gap:'12px',
        padding:'8px 0',borderBottom:'1px solid #e7eaee'});
      Object.assign(details.style, {minWidth:0,overflowWrap:'anywhere'});
      name.textContent = row.name;
      meta.textContent = sizeLabel(row.size) + ' · ' + date.format(row.completedAt);
      link.href = url(row);
      link.download = row.name;
      link.textContent = '下载';
      link.style.flexShrink = '0';
      link.setAttribute('aria-label', '下载 ' + row.name);
      link.addEventListener('click', () => remember(row.id));
      details.append(name, meta);
      item.append(details, link);
      existing.set(row.id, item);
    }
    for (const item of [...list.children]) {
      if (!files.has(item.dataset.id)) item.remove();
    }
    if (!list.children.length) list.textContent = '';
    for (const [index, row] of rows.entries()) {
      const item = existing.get(row.id);
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null);
    }
  }

  function show(open) {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) {
      unread.clear();
      render();
      refresh();
    }
  }
  button.addEventListener('click', () => show(panel.hidden));
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !container.contains(event.target)) show(false);
  }, true);
  window.addEventListener('keydown', event => {
    if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      show(false);
      button.focus();
    }
  }, true);

  function persist() {
    try { sessionStorage.setItem(store, JSON.stringify({epoch,lastSeenSeq,triggered:[...triggered]})); } catch {}
  }

  function remember(id) {
    triggered.add(id);
    while (triggered.size > 1000) triggered.delete(triggered.values().next().value);
    persist();
  }

  function launchNext() {
    const file = pending.shift();
    if (!file) { queueTimer = null; return; }
    queued.delete(file.id);
    lastSeenSeq = Math.max(lastSeenSeq, file.seq);
    if (!triggered.has(file.id) && files.has(file.id)) {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.title = '远程文件下载';
      frame.src = url(file);
      document.body.append(frame);
      setTimeout(() => frame.remove(), 120000);
      status('已拉起本地下载：' + file.name + '（如被拦截可点顶部“下载”）');
    }
    remember(file.id);
    queueTimer = setTimeout(launchNext, 350);
  }

  function accept(payload, snapshot) {
    const incoming = snapshot ? payload.files : [payload.file];
    if (epoch !== payload.epoch) {
      epoch = payload.epoch;
      // A first snapshot establishes which files were already available when the tab joined.
      lastSeenSeq = snapshot ? incoming.reduce((max, file) => Math.max(max, file.seq), 0) : 0;
      pending.length = 0;
      queued.clear();
      unread.clear();
      files.clear();
      persist();
    }
    if (snapshot) files.clear();
    for (const file of incoming) {
      files.set(file.id, file);
      if (file.seq <= lastSeenSeq || triggered.has(file.id) || queued.has(file.id)) continue;
      pending.push(file);
      queued.add(file.id);
      if (panel.hidden) unread.add(file.id);
    }
    for (const id of unread) if (!files.has(id)) unread.delete(id);
    pending.sort((a,b) => a.seq-b.seq);
    if (!queueTimer && pending.length) launchNext();
    render();
  }

  async function refresh() {
    if (polling) return;
    polling = true;
    const before = revision;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(api + '/downloads', {signal:controller.signal});
      if (!response.ok) return;
      const payload = await response.json();
      if (before === revision) accept(payload, true);
    } catch {} finally { clearTimeout(timeout); polling = false; }
  }

  function startPolling() {
    fallbackTimer = null;
    if (!pollTimer) { refresh(); pollTimer = setInterval(refresh, 1500); }
  }
  function scheduleFallback() {
    if (!fallbackTimer && !pollTimer) fallbackTimer = setTimeout(startPolling, 4500);
  }
  function connectEvents() {
    const events = new EventSource(api + '/downloads/events');
    events.addEventListener('init', event => {
      revision++;
      accept(JSON.parse(event.data), true);
      clearInterval(pollTimer);
      clearTimeout(fallbackTimer);
      pollTimer = fallbackTimer = null;
    });
    events.addEventListener('download-completed', event => {
      revision++;
      accept(JSON.parse(event.data), false);
    });
    events.addEventListener('error', () => {
      scheduleFallback();
      if (events.readyState === EventSource.CLOSED) setTimeout(connectEvents, 4500);
    });
    scheduleFallback();
  }
  try { connectEvents(); } catch { startPolling(); }
}
