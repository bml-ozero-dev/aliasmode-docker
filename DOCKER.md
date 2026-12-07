# AliasMode Linux Docker

此仓库基于 [AliasMode](https://github.com/aliasmode/aliasmode)，已合并官方 `main` 至 `003f3677f09d0220be068e6858e2b2367cef043f`（应用版本 `0.1.0-beta.77`）。`main` 是 Docker 可部署分支，`upstream` 跟踪官方 `main`，`sync/upstream-main` 用于提交同步 PR。

## 启动

在仓库根目录运行以下命令。镜像使用 `linux/amd64`，首次构建会下载 Google Chrome、AliasMode Firefox、Bun、Selkies、Mihomo 和 `kdocs-cli`。选用 AliasMode Chromium 的配置在首次启动浏览器时按上游校验值下载运行时。

```sh
docker compose up -d --build
docker compose logs -f aliasmode
curl -fsS http://127.0.0.1:14800/health
curl -fsS http://127.0.0.1:50420/ui/api/health
```

| 端口 | 用途 | 默认主机绑定 |
| --- | --- | --- |
| `14800` | 公司远程浏览器入口，使用公司密码登录 | `0.0.0.0` |
| `50420` | AliasMode 管理界面和本地 API | `127.0.0.1` |

首次启动会把随机密码写入 `./data/account-browser/server-private.json`。在有权限的本地终端执行 `docker compose exec aliasmode cat /data/account-browser/server-private.json` 可查看。也可以在 Compose `.env` 中设置 `COMPANY_PASSWORD` 后重建容器，启动时会将该值写入同一个文件。

| 环境变量 | 用途 |
| --- | --- |
| `COMPANY_BIND_IP`、`DASHBOARD_BIND_IP` | 控制两个端口绑定到哪个主机地址 |
| `COMPANY_PASSWORD` | 设置公司入口密码 |
| `PERSONAL_CONNECTION_FILE` | 指定已挂载到容器内的 WPS 连接文件路径 |
| `COMPANY_MAX_CONTEXTS`、`COMPANY_MAX_PER_OWNER`、`COMPANY_RESERVE_GB` | 在 Compose 的 `environment` 中配置远程会话容量 |
| `MIHOMO_SUBSCRIPTION_URL`、`MIHOMO_DEFAULT_PROXY` | 在 Compose 的 `environment` 中配置订阅和默认代理 |

`data/` 保存应用数据和生成的密码，`remote-state/` 保存远程会话注册状态，`browser-homes/` 保存远程用户及浏览器资料。首次装载会从 `packaging/` 的模板生成运行配置、隐私配置和 Mihomo 配置。基础隐私规则和特定配置的调度名单默认留空，可在数据目录中按实际部署填写。

构建可通过 `docker compose build --build-arg APT_MIRROR=http://deb.debian.org` 等方式覆盖依赖源。可配置的参数包括 `APT_MIRROR`、`BUN_VERSION`、`BUN_REGISTRY`、`CHROME_DEB_URL`、`SELKIES_VERSION`、`SELKIES_DOWNLOAD_BASE`、`MIHOMO_VERSION`、`MIHOMO_DOWNLOAD_BASE` 和 `KDOCS_CLI_VERSION`。默认 Chrome URL 指向当前稳定版。需要锁定 Chrome 版本时，请传入固定版本的 `.deb` URL。

上游 `beta.77` 的 Playwright 补丁仍缺少一个 diff 分隔换行。镜像在运行 `bun install --frozen-lockfile` 前修复容器内的补丁副本。Git 中的三个补丁保留上游原始内容。

## 可选 WPS 连接

复制 `personal-connection.example.json` 为 `personal-connection.json`，填写实际 WPS 同步脚本 URL、令牌和至少 12 位的同步密码。`autoDiscover` 为 `true` 时，可保留空的 `profileIds`；也可以填写待同步的配置 ID。若使用命令行同步，再添加 `"transport": "cli"`、`"cliToken": "<授权令牌>"` 和 `"cliTarget": {"fileId": "<文件 ID>", "sheetId": 1}`。

取消 `docker-compose.yml` 中连接文件挂载行的注释，执行 `docker compose up -d`。启动按 `PERSONAL_CONNECTION_FILE`、`/data/account-browser/personal-connection.json`、`/app/personal-connection.json` 的顺序解析，显式路径优先。也可以挂载旧版导出的 `account-browser-personal-seed-v1` 连接文件。首次导入后复用数据目录内的配置和凭据。省略连接文件时，应用仍可启动并提供本地管理界面与远程入口。

## 同步上游

每天 UTC `02:00` 运行 `Sync AliasMode upstream`，也可以在 Actions 手动触发。同步先更新镜像分支，再基于 `main` 尝试三方合并。合并成功会创建或更新同步 PR，冲突会创建或更新带路径清单的 Issue。仓库需启用 Issues 和允许 Actions 创建 PR。仓库令牌创建的 PR 可能需要有写权限的用户批准 CI 工作流。若需要自动触发 CI，或上游包含工作流文件改动而仓库令牌权限不足，可配置具有本仓库相应写权限的 `UPSTREAM_SYNC_TOKEN`。

日常同步由人工审核合并。手动触发时可选择 `auto_merge`，由 GitHub 在满足分支规则及必需的检查后合并。发布后应将 Docker CI 设置为 `main` 的必需检查，并在仓库设置中启用自动合并。

收到冲突 Issue 后，从个人仓库的 `main` 建立待审分支，在本地解决冲突后提交 PR。以下命令假定本地还没有同名分支，已有同名分支时可改用新的分支名。

```sh
git fetch origin
git checkout -b sync/upstream-main origin/main
git merge origin/upstream
# 编辑冲突文件并完成验证，然后记录合并。
git add <解决后的文件>
git commit
git push -u origin HEAD:refs/heads/sync/upstream-manual
gh pr create --base main --head sync/upstream-manual
```
