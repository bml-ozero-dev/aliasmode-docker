(() => {
  let current;
  let connectedCount = 0;
  let warmCount = 0;
  let connectedIds = new Set();
  let warmIds = new Set();

  const style = document.createElement('style');
  style.textContent =
    '.original-table th:last-child{width:176px!important}' +
    '.home-row-actions{display:flex;gap:6px;align-items:center;justify-content:flex-end}' +
    '.personal-close-env{white-space:nowrap;border:1px solid #d5dce6;background:#fff;color:#475569;padding:5px 10px;border-radius:6px;cursor:pointer;font:inherit}' +
    '.personal-close-env:hover:not(:disabled){border-color:#cf3535;color:#cf3535}' +
    '.personal-close-env:disabled{opacity:.55;cursor:not-allowed}';
  document.head.append(style);

  const applyStatus = () => {
    const box = document.querySelector('.original-cloud>span');
    if (!box) return;
    let label = box.querySelector('.personal-conn-count');
    if (!label) {
      label = document.createElement('small');
      label.className = 'personal-conn-count';
      box.append(label);
    }
    const perOwner = current?.limits?.perOwner;
    const text = perOwner
      ? `当前 ${connectedCount} 个连接 · 运行中 ${warmCount}/${perOwner}`
      : `当前 ${connectedCount} 个连接`;
    if (label.textContent !== text) label.textContent = text;
  };

  const refresh = async () => {
    const r = await fetch('/uploaded/runtime', { cache: 'no-store' });
    if (!r.ok) throw Error('个人页面状态读取失败');
    current = await r.json();
    const active = current.contexts.filter(c => c.connected);
    const warm = current.contexts.filter(c => c.warm);
    connectedCount = active.length;
    warmCount = warm.length;
    connectedIds = new Set(active.map(c => c.sourceAccountId));
    warmIds = new Set(warm.map(c => c.sourceAccountId));
    applyStatus();
    return current;
  };

  window.accountRemoteDefaultUrls = async (id, fallback) => (await refresh()).defaults[id] || fallback;
  window.accountRemoteAfterDefaultsSave = async (id, urls) => {
    const state = await refresh();
    const r = await fetch('/uploaded/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-personal-csrf': state.csrf },
      body: JSON.stringify({ profileId: id, urls }),
    });
    if (!r.ok) throw Error('我的默认网页未保存，请重试');
    await refresh();
  };

  const ids = () => new Set((document.documentElement.dataset.uploadedRemoteIds || '').split(',').filter(Boolean));

  document.addEventListener(
    'click',
    async e => {
      if (document.documentElement.dataset.browserViewMode === 'native') return;
      const b = e.target.closest?.('.home-row-actions>button');
      const row = b?.closest('tr[id^="home-row-"]');
      if (!row || b.classList.contains('home-default-page') || b.classList.contains('home-more')) return;
      const id = row.id.slice(9);
      if (!ids().has(id)) return;

      if (b.classList.contains('personal-close-env')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        b.disabled = true;
        const oldText = b.textContent;
        b.textContent = '关闭中…';
        try {
          const state = current || (await refresh());
          const r = await fetch('/uploaded/close', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-personal-csrf': state.csrf },
            body: JSON.stringify({ profileId: id }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw Error(data.error || '关闭远程环境失败');
          await refresh();
          labels();
        } catch (err) {
          b.disabled = false;
          b.textContent = oldText;
          b.title = err.message || '关闭远程环境失败';
          alert(err.message || '关闭远程环境失败');
        }
        return;
      }

      if (!b.matches('.home-primary,.home-stop')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const target = '/uploaded/start?id=' + encodeURIComponent(id);
      const view = window.open('', 'personal-remote-' + id);
      if (!view) location.assign(target);
      else {
        try {
          if (!view.location.pathname.startsWith('/session/') || !connectedIds.has(id)) view.location.assign(target);
        } catch {
          view.location.assign(target);
        }
        view.focus();
      }
    },
    true
  );

  function labels() {
    if (document.documentElement.dataset.browserViewMode === 'native') return;
    applyStatus();
    const remoteIds = ids();
    for (const id of remoteIds) {
      const row = document.getElementById('home-row-' + id);
      if (!row) continue;
      const actions = row.querySelector('.home-row-actions');
      const button = actions?.querySelector('.home-primary,.home-stop');
      if (button) {
        if (button.textContent !== '启动') button.textContent = '启动';
        button.title = '进入我的独立页面，再次连接不重新加载网站';
        button.classList.remove('home-stop');
        button.classList.add('home-primary');
      }
      if (actions) {
        const existingClose = actions.querySelector('.personal-close-env');
        if (warmIds.has(id)) {
          if (!existingClose) {
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'personal-close-env';
            closeBtn.textContent = '关闭';
            closeBtn.title = '保存登录资料并立即关闭远程浏览器，释放名额';
            actions.append(closeBtn);
          }
        } else if (existingClose && !existingClose.disabled) {
          existingClose.remove();
        }
      }
      const copy = row.querySelector('.home-identity-copy');
      if (copy && copy.querySelector('small.home-muted:not(.personal-row-hint)') && !copy.querySelector('.personal-row-hint')) {
        const hint = document.createElement('small');
        hint.className = 'home-muted personal-row-hint';
        hint.textContent = '远程独立环境';
        copy.append(hint);
      }
      const presence = row.querySelector('.home-presence');
      if (presence && !presence.hidden) presence.hidden = true;
    }
    const foot = document.querySelector('.original-table-foot');
    if (foot) {
      let count = foot.querySelector('.personal-foot-count');
      if (!count) {
        count = document.createElement('span');
        count.className = 'personal-foot-count';
        foot.prepend(count);
      }
      const text = '当前 ' + document.querySelectorAll('tr.home-account-row').length + ' 个可用账号';
      if (count.textContent !== text) count.textContent = text;
    }
  }

  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      labels();
    });
  }).observe(document.body, { subtree: true, childList: true });
  setInterval(labels, 1000);
  refresh()
    .then(labels)
    .catch(() => {});
  setInterval(
    () =>
      refresh()
        .then(labels)
        .catch(() => {}),
    3000
  );
})();
