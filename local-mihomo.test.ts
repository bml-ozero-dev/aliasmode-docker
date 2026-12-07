import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MihomoBridge,
  MIHOMO_RULE_TARGET,
  buildRuntimeYaml,
  looksLikeClashYaml,
  parseShareUri,
  parseShareUriBatch,
} from "./local-mihomo.ts";
import { localRoutes, isAllowedLocalHost } from "./local-routes.ts";
import { ProfileStore } from "./store.ts";
import { LifecycleAdmissionController } from "./lifecycle-admission.ts";
import { ensureStateDirectories, statePaths } from "./paths.ts";

describe("Mihomo URI parsers", () => {
  test("parses ss:// SIP002 and legacy links", () => {
    const sip = parseShareUri("ss://YWVzLTI1Ni1nY206c2VjcmV0@1.2.3.4:8388#HK%20Node");
    expect(sip).toMatchObject({
      name: "HK Node",
      type: "ss",
      server: "1.2.3.4",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "secret",
    });

    const legacyPayload = Buffer.from("chacha20-ietf-poly1305:pass123@example.com:9443").toString("base64");
    const legacy = parseShareUri(`ss://${legacyPayload}#Legacy`);
    expect(legacy).toMatchObject({
      name: "Legacy",
      type: "ss",
      server: "example.com",
      port: 9443,
      cipher: "chacha20-ietf-poly1305",
      password: "pass123",
    });
  });

  test("parses vmess:// JSON base64 link", () => {
    const payload = Buffer.from(
      JSON.stringify({
        v: "2",
        ps: "JP-WS",
        add: "jp.example.com",
        port: "443",
        id: "11111111-1111-1111-1111-111111111111",
        aid: 0,
        scy: "auto",
        net: "ws",
        host: "cdn.example.com",
        path: "/ws",
        tls: "tls",
        sni: "cdn.example.com",
      }),
    ).toString("base64");
    const node = parseShareUri(`vmess://${payload}`);
    expect(node).toMatchObject({
      name: "JP-WS",
      type: "vmess",
      server: "jp.example.com",
      port: 443,
      uuid: "11111111-1111-1111-1111-111111111111",
      tls: true,
      servername: "cdn.example.com",
      network: "ws",
      "ws-opts": { path: "/ws", headers: { Host: "cdn.example.com" } },
    });
  });

  test("parses vless:// reality, trojan://, hysteria2://, socks5://", () => {
    const vless = parseShareUri(
      "vless://22222222-2222-2222-2222-222222222222@198.51.100.10:443?security=reality&sni=www.example.com&fp=chrome&pbk=pubkey123&sid=abcd&flow=xtls-rprx-vision&type=tcp#US-Reality",
    );
    expect(vless).toMatchObject({
      name: "US-Reality",
      type: "vless",
      server: "198.51.100.10",
      port: 443,
      tls: true,
      servername: "www.example.com",
      "client-fingerprint": "chrome",
      flow: "xtls-rprx-vision",
      "reality-opts": { "public-key": "pubkey123", "short-id": "abcd" },
    });

    const trojan = parseShareUri(
      "trojan://mypass@trojan.example.com:443?sni=trojan.example.com&allowInsecure=1&type=grpc&serviceName=grpcSvc#Trojan-gRPC",
    );
    expect(trojan).toMatchObject({
      name: "Trojan-gRPC",
      type: "trojan",
      server: "trojan.example.com",
      port: 443,
      password: "mypass",
      sni: "trojan.example.com",
      "skip-cert-verify": true,
      network: "grpc",
      "grpc-opts": { "grpc-service-name": "grpcSvc" },
    });

    const hy2 = parseShareUri("hy2://hyPass@hy.example.com:8443?sni=hy.example.com&insecure=1&obfs=salamander&obfs-password=obfspass#HY2");
    expect(hy2).toMatchObject({
      name: "HY2",
      type: "hysteria2",
      server: "hy.example.com",
      port: 8443,
      password: "hyPass",
      sni: "hy.example.com",
      "skip-cert-verify": true,
      obfs: "salamander",
      "obfs-password": "obfspass",
    });

    const socks = parseShareUri("socks5://user1:pass1@127.0.0.1:1080#LocalSocks");
    expect(socks).toMatchObject({
      name: "LocalSocks",
      type: "socks5",
      server: "127.0.0.1",
      port: 1080,
      username: "user1",
      password: "pass1",
    });
  });

  test("parses base64 batch and deduplicates duplicate names", () => {
    const raw = [
      "socks5://1.1.1.1:1080#Dup",
      "http://2.2.2.2:8080#Dup",
    ].join("\n");
    const encoded = Buffer.from(raw).toString("base64");
    const list = parseShareUriBatch(encoded);
    expect(list.map((n) => n.name)).toEqual(["Dup", "Dup (2)"]);
  });

  test("rejects unsupported protocol", () => {
    expect(() => parseShareUri("ftp://1.2.3.4:21")).toThrow(/不支持的代理协议/);
  });
});

describe("buildRuntimeYaml", () => {
  test("strips conflicting top-level keys, injects extra proxies and listeners", () => {
    const template = readFileSync(join(import.meta.dir, "packaging", "mihomo-template.yaml"), "utf8");
    const node = parseShareUri("socks5://10.0.0.2:1080#NodeA");
    const out = buildRuntimeYaml(
      `mixed-port: 7890\nexternal-controller: 0.0.0.0:9090\ntun:\n  enable: true\n${template}`,
      {
        controllerAddr: "127.0.0.1:50710",
        secret: "sec123",
        extraProxies: [node],
        listeners: [
          {
            name: "acc-p1",
            type: "mixed",
            listen: "127.0.0.1",
            port: 50430,
            udp: true,
            proxy: "NodeA",
            users: [{ username: "account-browser", password: "pw1" }],
          },
        ],
      },
    );

    expect(out).not.toContain("mixed-port:");
    expect(out).not.toContain("0.0.0.0:9090");
    expect(out).not.toContain("tun:");
    expect(out).toContain('external-controller: "127.0.0.1:50710"');
    expect(out).toContain('secret: "sec123"');
    expect(out).toContain('"name":"NodeA"');
    expect(out).toContain('      - "NodeA"');
    expect(out).toContain('"port":50430');
    expect(looksLikeClashYaml(out)).toBe(true);
  });
});

describe("MihomoBridge lifecycle and account binding", () => {
  test("validates, runs, binds accounts, and fails closed when stopped", async () => {
    const root = mkdtempSync(join(tmpdir(), "mihomo-bridge-test-"));
    try {
      // Fake mihomo executable using bun to simulate `-v`, `-t`, and running controller + listener sockets.
      const fakeScript = join(root, "fake-mihomo.ts");
      writeFileSync(
        fakeScript,
        `
        import { readFileSync } from "node:fs";
        const args = process.argv.slice(2);
        if (args.includes("-v")) {
          console.log("Mihomo Meta v1.19.34 test-fake");
          process.exit(0);
        }
        const fIdx = args.indexOf("-f");
        const cfg = fIdx >= 0 ? readFileSync(args[fIdx + 1], "utf8") : "";
        if (cfg.includes("INVALID_YAML_TEST")) {
          console.error("invalid config marker");
          process.exit(1);
        }
        if (args.includes("-t")) {
          process.exit(0);
        }
        const ctrlMatch = cfg.match(/external-controller:\\s*"127\\.0\\.0\\.1:(\\d+)"/);
        const ctrlPort = Number(ctrlMatch?.[1] || 0);
        const listenersIdx = cfg.indexOf("\\nlisteners:");
        const listenersText = listenersIdx >= 0 ? cfg.slice(listenersIdx) : "";
        const listenerPorts = [...listenersText.matchAll(/"port":(\\d+)/g)].map(m => Number(m[1]));
        const servers = [];
        for (const p of listenerPorts) {
          servers.push(Bun.listen({ hostname: "127.0.0.1", port: p, socket: { data() {} } }));
        }
        const httpServer = Bun.serve({
          hostname: "127.0.0.1",
          port: ctrlPort,
          fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/proxies") {
              return Response.json({
                proxies: {
                  DIRECT: { type: "Direct" },
                  PROXY: { type: "Selector", now: "NodeA", all: ["NodeA", "DIRECT"] },
                  NodeA: { type: "Socks5", alive: true, history: [{ delay: 42 }] },
                },
              });
            }
            if (url.pathname.endsWith("/delay")) {
              return Response.json({ delay: 38 });
            }
            return Response.json({ ok: true });
          },
        });
        process.on("SIGTERM", () => {
          httpServer.stop(true);
          for (const s of servers) s.stop(true);
          process.exit(0);
        });
        setInterval(() => {}, 1000);
        `,
      );

      const logs: string[] = [];
      const bridge = new MihomoBridge(root, (m) => logs.push(m), { binPath: process.execPath, binArgs: [fakeScript] });
      await bridge.start();
      expect(bridge.isRunning()).toBe(true);

      const imported = await bridge.importShareUris("socks5://10.0.0.5:1080#NodeA");
      expect(imported).toHaveLength(1);

      const binding = await bridge.bindAccount("acc123", "NodeA");
      expect(binding?.profileId).toBe("acc123");
      expect(binding?.localPort).toBeGreaterThanOrEqual(50430);

      const resolved = bridge.resolveProxyForAccount("acc123");
      expect(resolved).toMatchObject({
        type: "http",
        host: "127.0.0.1",
        port: String(binding!.localPort),
        user: "account-browser",
        target: "NodeA",
        running: true,
      });

      const ruleBinding = await bridge.bindAccount("acc456", MIHOMO_RULE_TARGET);
      expect(ruleBinding?.target).toBe(MIHOMO_RULE_TARGET);
      expect(bridge.resolveProxyForAccount("acc456")?.port).toBe(
        String(ruleBinding!.localPort),
      );

      const delay = await bridge.testProxyDelay("NodeA");
      expect(delay.delay).toBe(38);

      await expect(bridge.saveConfigYaml("INVALID_YAML_TEST: true\n")).rejects.toThrow(/校验失败/);
      expect(bridge.isRunning()).toBe(true);

      await bridge.stop();
      expect(bridge.isRunning()).toBe(false);
      // Fail-closed: binding still exists, but running is false so caller refuses direct launch.
      expect(bridge.resolveProxyForAccount("acc123")?.running).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  test("localRoutes exposes Mihomo endpoints and rejects cross-site / stopped kernel", async () => {
    const root = mkdtempSync(join(tmpdir(), "mihomo-routes-test-"));
    let store: ProfileStore | undefined;
    let bridge: MihomoBridge | undefined;
    try {
      const fakeScript = join(root, "fake-mihomo.ts");
      writeFileSync(
        fakeScript,
        `
        import { readFileSync } from "node:fs";
        const args = process.argv.slice(2);
        if (args.includes("-v")) { console.log("Mihomo Meta v1.19.34 test-fake"); process.exit(0); }
        if (args.includes("-t")) { process.exit(0); }
        const cfg = readFileSync(args[args.indexOf("-f") + 1], "utf8");
        const ctrlPort = Number(cfg.match(/external-controller:\\s*"127\\.0\\.0\\.1:(\\d+)"/)?.[1] || 0);
        const listenersIdx = cfg.indexOf("\\nlisteners:");
        const listenersText = listenersIdx >= 0 ? cfg.slice(listenersIdx) : "";
        const listenerPorts = [...listenersText.matchAll(/"port":(\\d+)/g)].map(m => Number(m[1]));
        const servers = listenerPorts.map(p => Bun.listen({ hostname: "127.0.0.1", port: p, socket: { data() {} } }));
        const httpServer = Bun.serve({
          hostname: "127.0.0.1",
          port: ctrlPort,
          fetch() { return Response.json({ proxies: { DIRECT: { type: "Direct" } } }); },
        });
        process.on("SIGTERM", () => { httpServer.stop(true); servers.forEach(s => s.stop(true)); process.exit(0); });
        setInterval(() => {}, 1000);
        `,
      );
      const paths = statePaths(root);
      ensureStateDirectories(paths);
      store = new ProfileStore(paths.database);
      const admission = new LifecycleAdmissionController();
      const launcher = { profileDeletionBlocked: () => false } as any;
      bridge = new MihomoBridge(root, () => {}, { binPath: process.execPath, binArgs: [fakeScript] });
      await bridge.start();

      const handler = localRoutes({ store, launcher, paths, admission, nonce: "n1", mihomo: bridge, shutdown: () => {} });

      const statusRes = await handler(new Request("http://127.0.0.1:50420/local/proxy-status"));
      expect(statusRes?.status).toBe(200);
      const statusJson = await statusRes!.json() as any;
      expect(statusJson.mihomo.running).toBe(true);

      const impRes = await handler(
        new Request("http://127.0.0.1:50420/local/mihomo-import-uri", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:50420" },
          body: JSON.stringify({ uri: "socks5://1.2.3.4:1080#S1", profileId: "cloud_acc_1" }),
        }),
      );
      expect(impRes?.status).toBe(200);

      const resOk = await handler(new Request("http://127.0.0.1:50420/local/mihomo-resolve?profileId=cloud_acc_1"));
      expect(resOk?.status).toBe(200);
      const resOkJson = await resOk!.json() as any;
      expect(resOkJson.proxy).toMatchObject({ type: "http", host: "127.0.0.1", user: "account-browser" });
      expect(resOkJson.target).toBe("S1");
      expect(Number(resOkJson.proxy.port)).toBeGreaterThanOrEqual(50430);

      // Cross-site blocked
      const crossRes = await handler(
        new Request("http://127.0.0.1:50420/local/mihomo-bind", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
          body: JSON.stringify({ profileId: "cloud_acc_1", target: "" }),
        }),
      );
      expect(crossRes?.status).toBe(403);

      // Stopped kernel fails closed on resolve
      await bridge.stop();
      const resStopped = await handler(new Request("http://127.0.0.1:50420/local/mihomo-resolve?profileId=cloud_acc_1"));
      expect(resStopped?.status).toBe(503);

      // LAN hosts are allowed for same-origin requests, public/external hosts are rejected
      expect(isAllowedLocalHost("127.0.0.1")).toBe(true);
      expect(isAllowedLocalHost("localhost")).toBe(true);
      expect(isAllowedLocalHost("192.168.10.25")).toBe(true);
      expect(isAllowedLocalHost("10.0.1.8")).toBe(true);
      expect(isAllowedLocalHost("172.16.5.9")).toBe(true);
      expect(isAllowedLocalHost("8.8.8.8")).toBe(false);
      expect(isAllowedLocalHost("evil.com")).toBe(false);

      const lanStatus = await handler(new Request("http://192.168.10.25:50420/local/proxy-status"));
      expect(lanStatus?.status).toBe(200);

      const extStatus = await handler(new Request("http://evil.com:50420/local/proxy-status"));
      expect(extStatus?.status).toBe(403);
    } finally {
      await bridge?.stop().catch(() => {});
      try { store?.close(); } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
});
