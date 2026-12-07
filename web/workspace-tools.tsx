import { useEffect, useRef, useState } from "react";

export const LOCAL_TOOLS = [
  { path: "/local/wps-sync", label: "云端备份与同步" },
  { path: "/local/wps-shared", label: "共用收藏与扩展" },
  { path: "/local/proxy", label: "导入代理链接" },
  { path: "/local/transfer", label: "加密迁移" },
] as const;
export type LocalToolPath = (typeof LOCAL_TOOLS)[number]["path"];
export type SaveScope = "all" | "local" | "cloud" | "unknown";

export function matchesSaveScope(scope: SaveScope, saved: boolean | null | undefined): boolean {
  return scope === "all" || (scope === "local" && saved === false) ||
    (scope === "cloud" && saved === true) || (scope === "unknown" && saved == null);
}

/** Only route known, same-origin pages. Downloads and review windows keep their own behavior. */
export function resolveWorkspaceLink(href: string, origin: string): LocalToolPath | "profiles" | null {
  if (!href.trim() || href.startsWith("#")) return null;
  try {
    const url = new URL(href, origin);
    if (url.origin !== origin || url.search || url.hash) return null;
    if (url.pathname === "/") return "profiles";
    return LOCAL_TOOLS.find((tool) => tool.path === url.pathname)?.path ?? null;
  } catch { return null; }
}

/** Keep opened forms mounted when switching tools so drafts are not silently discarded. */
export function LocalToolPanels({ active, opened, onNavigate, showSharedHome = false, refreshKey = "", onExtensions, sharedSection = 'bookmarks', onSharedSection, sharedProfile }: {
  active: LocalToolPath | null;
  opened: LocalToolPath[];
  onNavigate: (path: LocalToolPath | null) => void;
  showSharedHome?: boolean;
  refreshKey?: string;
  onExtensions?: () => void;
  sharedSection?: string;
  onSharedSection?: (section:string) => void;
  sharedProfile?: string;
}) {
  const [loaded, setLoaded] = useState<Record<string, boolean>>({});
  const frames = useRef<Record<string, HTMLIFrameElement | null>>({});
  const cleanup = useRef<Record<string, () => void>>({});
  useEffect(() => () => { Object.values(cleanup.current).forEach(dispose => dispose()); }, []);
  useEffect(() => {
    const doc=frames.current['/local/wps-shared']?.contentDocument;
    if(doc){doc.documentElement.dataset.workspaceSection=sharedSection;if(sharedProfile)doc.dispatchEvent(new CustomEvent('workspace-profile',{detail:sharedProfile}));}
  }, [sharedSection, sharedProfile, active, loaded]);
  useEffect(() => {
    if (showSharedHome || active === "/local/wps-shared") {
      frames.current["/local/wps-shared"]?.contentDocument?.dispatchEvent(new Event("workspace-refresh"));
    }
  }, [active, showSharedHome, refreshKey]);
  return <>
    {opened.map((path) => {
      const tool = LOCAL_TOOLS.find((item) => item.path === path)!;
      const shared = path === "/local/wps-shared";
      const home = shared && showSharedHome;
      return <section key={path} className={`local-tool-panel${shared ? " shared-tool-panel" : ""}${home ? " home-shared-panel" : ""}`} hidden={active !== path && !home} aria-label={home ? "常用设置" : tool.label}>
        <div className="local-tool-heading">
          {home ? <><h2>常用设置，直接在这里改</h2><span>共用内容集中管理，启动网页按环境设置</span></> : <>
            <button className="btn" type="button" onClick={() => onNavigate(null)}>← 返回账号列表</button>
            <span>切换页面保留本页填写内容，刷新整个浏览器前请保存。</span>
            <a className="btn" href={path} target="_blank" rel="noreferrer">独立打开</a>
          </>}
        </div>
        {shared&&!home&&<nav className="shared-section-tabs" aria-label="常用设置内容">{[['bookmarks','共用收藏'],['pages','启动网页'],['extensions','扩展']].map(([key,label])=><button key={key} className="btn" aria-pressed={sharedSection===key} onClick={()=>onSharedSection?.(key!)}>{label}</button>)}</nav>}
        {!loaded[path] && <p role="status">正在载入{tool.label}…</p>}
        <iframe ref={frame => { frames.current[path] = frame; }} src={path} title={tool.label} onLoad={(event) => {
          setLoaded((previous) => ({ ...previous, [path]: true }));
          const frame = event.currentTarget;
          try {
            const doc = frame.contentDocument;
            cleanup.current[path]?.();
            if (doc && shared) {
              doc.documentElement.classList.add("embedded");
              doc.documentElement.dataset.workspaceSection=sharedSection;
              if(!doc.getElementById('shared-section-style')){
                const style=doc.createElement('style');style.id='shared-section-style';
                style.textContent='.embedded .shared-grid{grid-template-columns:1fr}.embedded .shared-grid>.panel{display:none}.embedded[data-workspace-section=bookmarks] .shared-grid>.panel:nth-child(1),.embedded[data-workspace-section=pages] .shared-grid>.panel:nth-child(2),.embedded[data-workspace-section=extensions] .shared-grid>.panel:nth-child(3){display:flex}.embedded .bookmark-tree{height:auto;max-height:400px}.embedded{--blue:#1677ff}';doc.head.appendChild(style);
              }
              const syncTheme = () => { doc.documentElement.dataset.theme = document.documentElement.dataset.theme || "light"; };
              syncTheme();
              const themeObserver = new MutationObserver(syncTheme);
              themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
              const fit = () => {
                const main = doc.querySelector("main");
                if (main && frame.clientWidth > 0) frame.style.height = `${Math.ceil(main.getBoundingClientRect().height + 12)}px`;
              };
              const sizeObserver = new ResizeObserver(fit);
              const main = doc.querySelector("main");
              if (main) sizeObserver.observe(main);
              fit();
              cleanup.current[path] = () => { themeObserver.disconnect(); sizeObserver.disconnect(); };
            }
            if (doc && !shared && !doc.getElementById("embedded-workspace-style")) {
              const style = doc.createElement("style");
              style.id = "embedded-workspace-style";
              style.textContent = "body{background:#fff}main{max-width:none;margin:0 auto;padding:18px 24px}main>header{display:none}main>h1{display:none}section{margin:12px 0;padding:18px;border-radius:8px}h2{font-size:16px}p,small{font-size:13px}@media(max-width:600px){main{padding:12px}}";
              doc.head.appendChild(style);
            }
            frame.contentDocument?.addEventListener("click", (click) => {
              if (click.defaultPrevented || click.button !== 0 || click.ctrlKey || click.metaKey || click.shiftKey || click.altKey) return;
              const target = click.target as Element | null;
              if (target?.closest?.('[data-workspace-view="extensions"]') && onExtensions) { click.preventDefault(); onExtensions(); return; }
              const anchor = target?.closest?.("a");
              if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
              const route = resolveWorkspaceLink(anchor.getAttribute("href") ?? "", window.location.origin);
              if (route === null) return;
              click.preventDefault();
              onNavigate(route === "profiles" ? null : route);
            });
          } catch { /* The standalone link remains available if the frame navigates away. */ }
        }} />
      </section>;
    })}
  </>;
}
