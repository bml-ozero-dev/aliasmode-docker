import { renderToStaticMarkup } from "react-dom/server";
import { normalizeBundle } from "./session";
import type { ProfileStore } from "./store";

const date = (ms: number) => new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Shanghai",
}).format(ms);

function RecordChoice({ fields, title }: { fields: object; title: string }) {
  return <input type="radio" name="record" aria-label={"选择记录 " + title} data-title={title} data-fields={JSON.stringify(fields)}/>;
}

function Inventory({ store, id }: { store: ProfileStore; id: string }) {
  const profile = store.getProfile(id);
  if (!profile) return <p role="status">这个账号在本机不存在，请重新选择。</p>;
  const status = store.getSessionSnapshotStatus(id);
  if (status.status === "invalid") return <p role="alert">已保存的快照无法读取。</p>;
  if (status.status === "missing") return <p role="status">这个账号还没有保存网站数据。</p>;
  const encoded = store.getSessionBundle(id);
  const data = normalizeBundle(encoded ? JSON.parse(encoded) : { cookies: profile.cookies });
  const domains = new Map<string, typeof data.cookies>();
  for (const item of data.cookies) {
    const domain = item.domain || "未记录网站";
    if (!domains.has(domain)) domains.set(domain, []);
    domains.get(domain)!.push(item);
  }
  return <>
    <p><strong>{profile.name}</strong> · {status.savedAt ? "上次保存于 " + date(status.savedAt) + "（北京时间）" : "保存时间未记录"}。快照中的记录可能已被网站撤销。</p>
    {status.lastCapture?.status === "failed" && <p role="status">最近一次保存失败，以下是之前保存的数据。</p>}
    <section aria-label="单字段导出">
      <h2>导出选中字段</h2>
      <p id="selected-record">先在下方选择一条记录。</p>
      <label htmlFor="export-field">字段</label>
      <select id="export-field" disabled><option value="">请先选择记录</option></select>
      <label htmlFor="export-value">选中字段的实际值</label>
      <textarea id="export-value" readOnly rows={3}/>
      <div className="export-actions"><button type="button" id="copy-field" disabled>复制这个字段</button>
      <button type="button" id="export-field-file" disabled>导出这个字段</button></div>
    </section>
    <p role="status" aria-live="polite" id="field-status"/>
    <h2>网站记录 <small>{data.cookies.length} 条</small></h2>
    {!domains.size && <p>快照中没有网站记录。</p>}
    {Array.from(domains).sort(([a], [b]) => a.localeCompare(b)).map(([domain, items]) =>
      <section key={domain}><h3>{domain}</h3><div className="table-scroll"><table><thead><tr><th>选择</th><th>名称</th><th>实际值</th><th>适用路径</th><th>有效期</th></tr></thead>
        <tbody>{items.map((c, i) => <tr key={i}>
          <td><RecordChoice fields={c} title={domain + " · " + c.name + " · " + (c.path || "/")}/></td>
          <td>{c.name}</td><td><textarea readOnly aria-label={c.name + " 的实际值"} defaultValue={c.value} rows={2}/>
          <button type="button" className="copy-value">复制实际值</button></td>
          <td>{c.path || "/"}</td><td>{!c.expires || c.expires <= 0 ? "会话期间" :
          Number.isFinite(new Date(c.expires * 1000).getTime()) ? (c.expires * 1000 <= Date.now() ? "已过期 · " : "") + date(c.expires * 1000) : "未知"}</td></tr>)}</tbody>
      </table></div></section>)}
    <h2>网站本地存储 <small>{data.origins.length} 个来源</small></h2>
    {!data.origins.length && <p>这份快照没有收录网站本地存储。</p>}
    {data.origins.map((site, i) => <section key={i}><h3>{site.origin}</h3>
      <details><summary>本地存储键（{site.localStorage.length}）</summary>
        {site.localStorage.map((k, j) => <div className="storage-row" key={j}>
          <label><RecordChoice fields={k} title={site.origin + " · " + k.name}/> {k.name}</label>
          <textarea readOnly aria-label={k.name + " 的实际值"} defaultValue={k.value} rows={2}/>
          <button type="button" className="copy-value">复制实际值</button>
        </div>)}
      </details>
      <details><summary>网页数据库（{site.indexedDB?.length ?? 0}）</summary><ul>{site.indexedDB?.map((db, j) =>
        <li key={j}>{db && typeof db === "object" && "name" in db && typeof db.name === "string" ? db.name : "名称未记录"}</li>)}</ul></details>
    </section>)}
  </>;
}

export function siteDataPage(store: ProfileStore, id: string) {
  const profiles = store.listProfileNames();
  return "<!doctype html>" + renderToStaticMarkup(<html lang="zh-CN"><head>
    <meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
    <title>网站数据 · 多账号浏览器</title><style>{`
      *{box-sizing:border-box}body{margin:0;background:#f6f7f9;color:#17242d;font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif}
      main{max-width:900px;margin:0 auto;padding:32px 18px 60px}a{color:#14567d}h1{font-size:28px}h2{margin:28px 0 8px;font-size:20px}
      h3{font-size:16px;margin:0 0 8px}p,small{color:#485b68}small{font-size:14px;font-weight:400}
      form{display:flex;align-items:center;flex-wrap:wrap;gap:10px}select,button{font:inherit;max-width:100%;padding:7px 12px;border:1px solid #83939f;border-radius:5px}
      button{background:#205b83;color:white;cursor:pointer}section{background:white;margin:10px 0;padding:16px;border:1px solid #d3dce2;border-radius:7px}
      table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{padding:8px 4px;text-align:left;border-bottom:1px solid #e2e7eb;vertical-align:top;overflow-wrap:anywhere}
      th:first-child{width:7%}th:nth-child(2){width:20%}th:nth-child(3){width:36%}th:nth-child(4){width:12%}h3,li{overflow-wrap:anywhere}summary{cursor:pointer;padding:5px}select:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid #126698;outline-offset:2px}
      textarea{display:block;width:100%;max-width:100%;min-height:56px;resize:vertical;font:14px/1.6 monospace;border:1px solid #83939f;border-radius:4px;padding:6px}
      .table-scroll{overflow-x:auto}table{min-width:640px}
      label[for="export-field"],label[for="export-value"]{display:block;margin:12px 0 4px}
      .export-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
      .storage-row{margin:12px 0}button:disabled{opacity:.55;cursor:default}.copy-value{margin-top:6px;font-size:13px}
    `}</style></head><body><main><a href="/">返回账号列表</a><h1>网站数据</h1>
      <form method="get" action="/local/site-data"><label htmlFor="account">本机账号</label>
        <select id="account" name="profile" defaultValue={profiles.some(p=>p.id===id)?id:""} required>
          <option value="">选择账号</option>{profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </select><button type="submit">查看已保存数据</button></form>
      {profiles.some(p => p.id === id) && <p><a href={"/local/transfer?profile=" + encodeURIComponent(id)}>加密备份当前账号</a></p>}
      {id && <Inventory store={store} id={id}/>}
    </main><script src="/local/site-data.js" defer/></body></html>);
}
