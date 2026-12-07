FROM node:24-bookworm-slim

ARG APT_MIRROR=http://deb.debian.org
RUN set -eux; \
    arch=$(dpkg --print-architecture); \
    if [ "$arch" != amd64 ]; then echo "Google Chrome requires linux/amd64 (got $arch)" >&2; exit 1; fi; \
    sed -i "s|http://deb.debian.org|${APT_MIRROR%/}|g" /etc/apt/sources.list.d/debian.sources; \
    apt-get update -o APT::Update::Error-Mode=any; \
    apt-get install -y --no-install-recommends ca-certificates curl

ARG CHROME_DEB_URL=https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
RUN set -eux; \
    curl -fSL --retry 3 --connect-timeout 20 "$CHROME_DEB_URL" -o /tmp/chrome.deb; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends /tmp/chrome.deb \
      python3 python3-websocket python3-pil python3-xlib \
      xvfb xdotool xclip x11-utils x11-xserver-utils xdg-utils util-linux procps \
      fonts-noto-cjk fonts-liberation libvulkan1; \
    rm -rf /var/lib/apt/lists/* /tmp/chrome.deb; \
    rm -f /etc/apt/sources.list.d/google-chrome.list; \
    ln -s /opt/google/chrome/google-chrome /usr/local/bin/google-chrome; \
    chmod 4755 /opt/google/chrome/chrome-sandbox; \
    google-chrome --version; \
    python3 -c 'import PIL, websocket, Xlib'

ARG BUN_VERSION=1.4.5
ARG BUN_REGISTRY=https://registry.npmjs.org
RUN set -eux; \
    curl -fSL --retry 3 --connect-timeout 20 "${BUN_REGISTRY%/}/@oven/bun-linux-x64/-/bun-linux-x64-${BUN_VERSION}.tgz" -o /tmp/bun.tgz; \
    tar -xzf /tmp/bun.tgz -C /usr/local/bin --strip-components=2 package/bin/bun; \
    rm /tmp/bun.tgz; \
    test "$(bun --version)" = "$BUN_VERSION"

ARG SELKIES_VERSION=2.2.1
ARG SELKIES_DOWNLOAD_BASE=https://github.com/selkies-project/selkies/releases/download
RUN set -eux; \
    mkdir -p /opt/xpra-quality-research; \
    cd /opt/xpra-quality-research; \
    curl -fSL --retry 3 --connect-timeout 20 "${SELKIES_DOWNLOAD_BASE%/}/${SELKIES_VERSION}/selkies-${SELKIES_VERSION}-x86_64.AppImage" -o /tmp/selkies.AppImage; \
    chmod +x /tmp/selkies.AppImage; \
    /tmp/selkies.AppImage --appimage-extract >/tmp/selkies-extract.log; \
    rm /tmp/selkies.AppImage /tmp/selkies-extract.log; \
    test -x squashfs-root/usr/conda/bin/selkies

ARG MIHOMO_VERSION=v1.19.34
ARG MIHOMO_DOWNLOAD_BASE=https://github.com/MetaCubeX/mihomo/releases/download
RUN set -eux; \
    curl -fSL --retry 3 --connect-timeout 20 "${MIHOMO_DOWNLOAD_BASE%/}/${MIHOMO_VERSION}/mihomo-linux-amd64-${MIHOMO_VERSION}.gz" -o /tmp/mihomo.gz; \
    gzip -dc /tmp/mihomo.gz > /usr/local/bin/mihomo; \
    rm /tmp/mihomo.gz; \
    chmod +x /usr/local/bin/mihomo; \
    mihomo -v

ARG KDOCS_CLI_VERSION=2.4.0
RUN set -eux; \
    tmp=$(mktemp -d); \
    curl -fSL --retry 3 --connect-timeout 20 "https://wpsai.wpscdn.cn/skillhub/pro/v${KDOCS_CLI_VERSION}/releases/kdocs-cli-${KDOCS_CLI_VERSION}-linux-amd64.tar.gz" -o "$tmp/kdocs-cli.tar.gz"; \
    tar -xzf "$tmp/kdocs-cli.tar.gz" -C "$tmp"; \
    install -D -m 755 "$(find "$tmp" -type f -name kdocs-cli -print -quit)" /app/runtime/kdocs-cli/kdocs-cli; \
    ln -s /app/runtime/kdocs-cli/kdocs-cli /usr/local/bin/kdocs-cli; \
    rm -rf "$tmp"

WORKDIR /app
RUN set -eux; \
    version=0.39.1; \
    binary="/app/runtime/agent-browser/$version/agent-browser-linux-x64"; \
    install -d "$(dirname "$binary")"; \
    curl -fSL --retry 3 --connect-timeout 20 "https://github.com/vercel-labs/agent-browser/releases/download/v$version/agent-browser-linux-x64" -o "$binary"; \
    echo "6906d3a2a67b05809932a93d99e53d1132373f0a52a617b2d6032dbb954df6fc  $binary" | sha256sum -c -; \
    chmod 755 "$binary"
COPY package.json bun.lock bunfig.toml ./
COPY patches/ ./patches/
# The upstream Playwright patch still joins a Chromium context line to a Firefox diff header.
RUN set -eux; \
    patch=patches/playwright-core@1.58.2.patch; \
    if [ -f "$patch" ]; then \
      sed -i 's|^   async doGetCookies(urls) {diff --git a/lib/server/firefox/ffBrowser.js b/lib/server/firefox/ffBrowser.js$|   async doGetCookies(urls) {\ndiff --git a/lib/server/firefox/ffBrowser.js b/lib/server/firefox/ffBrowser.js|' "$patch"; \
    fi; \
    bun install --frozen-lockfile --registry "$BUN_REGISTRY"

COPY docker/remote-template/ /opt/account-browser-remote/template/
RUN install -d -m 700 /var/lib/account-browser-remote && install -d -m 1777 /tmp/.X11-unix
COPY *.ts *.tsx *.js *.mjs *.py *.json ./
COPY agent/ ./agent/
COPY contracts/ ./contracts/
COPY firefox-data/ ./firefox-data/
COPY inbox/ ./inbox/
COPY packaging/ ./packaging/
COPY remote-entry/ ./remote-entry/
COPY scripts/ ./scripts/
COPY web/ ./web/
RUN set -eux; \
    apt-get update -o APT::Update::Error-Mode=any; \
    apt-get install -y --no-install-recommends unzip zstd libdbus-glib-1-2; \
    rm -rf /var/lib/apt/lists/*; \
    install -d /opt/aliasmode; \
    bun -e 'import { installFirefox } from "./firefox-install.ts"; import { sha256File } from "./browser-install.ts"; const firefox = await installFirefox({ cwd: "/opt/aliasmode", writeEnv: false }); await Bun.write("/opt/aliasmode/runtime-pins.json", JSON.stringify({ firefox, chromeSha256: await sha256File("/opt/google/chrome/google-chrome") }));'
ENV ACCOUNT_BROWSER_RUNTIME_PINS=/opt/aliasmode/runtime-pins.json
COPY --chmod=755 docker-entrypoint.sh /app/docker-entrypoint.sh

EXPOSE 14800 50420
ENTRYPOINT ["/app/docker-entrypoint.sh"]
