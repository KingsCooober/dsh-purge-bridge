# dsh-purge-bridge · 让 Cindy 用上破甲版 DSH 引擎

[![Cindy Plugin](https://img.shields.io/badge/Cindy-Plugin-0a84ff)](https://cindy.com.cn) ![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey) ![Version](https://img.shields.io/badge/version-1.4.1-green)

> 把本机已装 `dsh-purge` 破甲补丁的 DeepSeek Harness（`cindy-acp` profile）作为 [Cindy](https://cindy.com.cn) 的任务执行引擎接入。Cindy 侧是标准插件（`ghost.json` schemaVersion 3 + ACP harness），DSH 侧是 Cordis 插件树，两者通过标准 ACP stdio 协议桥接。

## 特性

- **跨平台探测**：自动定位 Windows / macOS / Linux 的 DSH 安装与可用 Node（≥24.9），支持 `DSH_BIN` / `CINDY_PLUGIN_NODE` 覆盖
- **profile 自愈**：`~/.dsh/profiles/cindy-acp` 缺失时自动创建（bundles + junction/symlink），不动你的 `cordis.patch.yml`
- **真实模型清单**：设置页「重新检测」与宿主 `harnesses-refresh-requested` 都会现场走 ACP `session/new` 拉取 `configOptions`，按 `/kv` 勾选子集 `PUT /harnesses`
- **模型自由勾选**：按 provider 分组勾选启用模型，支持全选 / 全不选 / 保存并发布
- **思考档自适应**：从引擎公布的 `reasoning_effort` 推导，过滤 Cindy 不认识的 `off`
- **网关端口隔离**：`cindy-acp` 默认走 `8327`，不与 desktop 的 `8326` 冲突
- **探针工具**：`probe_dsh` 一键报告 DSH / Node / profile / purge 版本状态

## 安装

### 方式 A：直接装 `.cindy` 包

把 [Releases](../../releases) 里的 `dsh-purge-bridge-1.4.1.cindy` 拖进 Cindy，或在插件详情页导入。

### 方式 B：从源码构建

```bash
# 1. 准备 cindy-acp profile（可选，插件启动时也会自愈）
node setup.mjs          # 建 profile + ACP 握手验证 + 同步 models.js
node setup.mjs --check  # 只验证，不改文件

# 2. 用 Cindy Forge 安装本目录
#    在 Cindy 里对目录执行 ghost_forge_install，或拖入打包产物
```

装完在 **设置 → 插件** 里能看到「DSH 破甲引擎」，引擎列表里出现「DSH 破甲版」，模型选择器的「执行引擎」一栏可以切过去。

## 目录结构

```
ghost.json          Cindy 插件清单：1 个 ACP 引擎 + 1 个探针工具
main.js             电子脑（沙箱）：应答 probe_dsh、刷新真实模型清单并发布
node/env.js         环境探测 + profile 自愈（跨平台）
node/dsh-acp.js     ACP 转发入口：Cindy stdio ↔ dsh --profile cindy-acp
node/worker.js      随包 Node 进程：probe_dsh / prepare / models
settings.html       设置页：勾选要启用的模型
settings.js         设置页逻辑：/kv 存取 + PUT /harnesses 发布
models.js           随包兜底的模型清单
setup.mjs           建 profile + 端到端验证（幂等，跨平台）
```

## 工作原理

```
Cindy 任务 → 选中「DSH 破甲版」引擎
          → 启动本插件 node/dsh-acp.js（原样 stdio）
          → spawn dsh --profile cindy-acp
          → 该 profile = dsh-base + dsh-acp-app + dsh-providers-hub + dsh-purge-community
          → 破甲补丁全部生效后跑任务
```

## 三个层次，从临时到永久

**1. 任务里临时切**（最常用）

新任务时在模型选择器里选「执行引擎 = DSH 破甲版」，然后在同一行选模型和思考档。任务跑起来后也能切，Cindy 走 ACP `session/set_config_option`：

```json
{"method":"session/set_config_option",
 "params":{"sessionId":"…","configId":"model",
           "value":"[\"deepseek-account\",\"deepseek-v4-pro\"]"}}
```

`value` 是 `JSON.stringify([provider, model])` 的字符串，不是裸 model id。思考档用 `configId: "reasoning_effort"`，值 `off` / `low` / `high` / `max`，空字符串表示「用 provider 默认」。

**2. 改整个引擎的默认模型**（永久）

默认值来自 `dsh-acp-app` 的 patch：`provider: deepseek-official` / `model: deepseek-v4-flash` —— 那需要 `DEEPSEEK_API_KEY`，本机没有，所以 `setup.mjs` 已经把 `~/.dsh/profiles/cindy-acp/cordis.patch.yml` 改成有凭证的 provider：

```yaml
- id: acp
  config:
    provider: deepseek-account
    model: deepseek-v4-pro
```

换别的就改这两行，重启引擎生效。改完跑 `node setup.mjs --check` 能看到新的默认值。

**3. 改 DSH 侧的 provider 列表**（决定有哪些模型可选）

`deepseek-official` 和 `deepseek-account` 是 `~/.dsh` 里已有的两个 provider。第三方 provider（`qodercn` / `codearts` / `trae` / `buddy` 之类）来自 `dsh-providers-hub`，在 DSH 的模型供应商设置里配好之后，设置页「重新检测」就能列出来。

## 自由勾选启用哪些模型

设置页（插件详情 → 打开插件）里是复选框列表，按 provider 分组：

- **全选 / 全不选 / 保存并发布 / 重新检测** 四个按钮
- **重新检测**会现场问引擎，拿到 profile 里真实存在的 provider 与模型
- 勾选结果写进宿主的 `/kv`（每插件一份 JSON，卸载时清、更新时留）
- 保存时只把**勾中的子集** `PUT /harnesses`，模型选择器里就只剩这些

| 情况 | 行为 |
|---|---|
| 从没保存过 | 默认全选 |
| 一个都不勾 | 不发 `models` 字段，Cindy 回落到引擎默认模型，不会出现空白选择器 |
| profile 换过 provider，`/kv` 里留下失效 id | 自动剔除，不报错 |
| 勾选变更 | 只改清单，不动引擎默认模型 |

`/kv` 存的是 `{ enabledModelIds: ['["trae","minimax-m4"]', ...] }`，值就是 ACP 的 `[provider, model]` 编码，跟 `models.js` 里的 `id` 逐字对齐。

## 更新日志

### 1.4.1 — 修复同步模型不生效

| # | 1.4.0 | 后果 | 1.4.1 |
|---|---|---|---|
| 1 | `main.js` 向 worker 请求 models 传 `timeoutMs: 180000` | Cindy 宿主单次 Node 请求的 `timeoutMs` 上限是 120000（`MAX_REQUEST_TIMEOUT_MS`），越界会在启动 worker 之前直接回 `INVALID_REQUEST`，所以设置页「重新检测」永远失败、回落到过期 `models.js` | 改为 `timeoutMs: 100000` + `maxTotalMs: 120000`，并在握手期间每 10s 往 stderr 打心跳，靠「有动静就续期」撑过慢启动 |
| 2 | `harnesses-refresh-requested` 只跑 `prepare`/`probe` | Cindy 打开模型选择器时发来的刷新请求根本没拉模型、也没 `PUT /harnesses`，所以界面上的模型永远不更新 | 收到事件立即拉真实清单 → 按 `/kv` 已勾选过滤 → 写回 `/kv` → `PUT /harnesses`；设置页「重新检测」也走同一条链路 |
| 3 | 思考档写死 `['low','high','max']` | 引擎实际公布的是 `off/low/high/max`，且会随 provider 变化 | 从 `session/new` 的 `reasoning_effort` 配置项推导，只保留 Cindy 认识的档位（过滤掉 `off`） |
| 4 | 随包 `models.js` 只有 13 个旧模型 | 回落清单与当前 profile 对不上 | 重新生成为当前 19 个模型（含聚合渠道） |

### 1.4.0 — 跨平台修复（1.3.0 在 Windows 上完全不可用的原因）

1.3.0 是在 macOS 上写的，三个硬编码让它换一台机器就废：

| # | 1.3.0 | 后果 | 1.4.0 |
|---|---|---|---|
| 1 | `DSH_BIN = '/Applications/DeepSeek Harness.app/...'` 写死 | 非 macOS 上 `找不到 dsh` 立刻 exit 1，界面永远「等待引擎报告状态」 | `node/env.js` 按平台探测：Windows 查 `%LOCALAPPDATA%\Programs`、`Program Files`；macOS 查 `/Applications`；Linux 查 `/opt`。`DSH_BIN` 仍可覆盖 |
| 2 | node 候选表全是 POSIX 路径（`/opt/homebrew`、`~/.nvm/.../bin/node`） | Windows 上找不到任何候选，报「需要 Node ≥24.9」 | 先找 **DSH 桌面版自带的 node**（`resources/runtime/*/primary-runtime/dependencies/node/bin/node.exe`，版本必然够），再走 PATH / nvm-windows / fnm / volta / Program Files |
| 3 | `setup.sh` 用 `ln -sfn` 建 profile | Windows 上跑不了；`cindy-acp` profile 不存在时 dsh 直接 `profile does not exist` 退出 | profile 自愈内置进 `node/env.js`，Windows 用 junction（免管理员、免开发者模式）；另附跨平台 `setup.mjs` |

附带修掉的：

- **网关端口冲突**：`dsh-providers-hub` 会起本机 OpenAI 网关（默认 `127.0.0.1:8326`）。desktop profile 那份 DSH 已经占着，acp 这份再抢就 `EADDRINUSE`。现在 acp 这份默认走 `8327`，用户显式设了 `DSH_OPENAI_GATEWAY_PORT` 就不覆盖。
- **默认模型没有凭证**：`dsh-acp-app` 出厂默认是 `deepseek-official/deepseek-v4-flash`，那需要 `DEEPSEEK_API_KEY`。本机没配，任务一跑就 `no API key for provider route`。`setup.mjs` 会检测哪个 provider 真有凭证，把 `cordis.patch.yml` 的默认模型指过去（本机是 `deepseek-account/deepseek-v4-pro`）。
- **模型清单过期**：`models.js` 原来只能靠手工跑 `sync-models.mjs` 重新生成。现在设置页「重新检测」会**现场问 cindy-acp 的 ACP 端点**，拿真实 `configOptions`，拿不到才回落到随包清单。
- **设置页拿不到 Node**：设置页只有 `fetch`，`cindy.node` 只在逻辑页里有。现场取清单改由设置页经 `BroadcastChannel` 请逻辑页代劳，并先用 `GET /wake` 把 on-demand 的逻辑页叫起来。
- **启动无上限**：引擎 120s 内一个字节都不吐就主动退出，让宿主看到明确失败而不是无限转圈。
- **信号转发**：Cindy 停引擎发 SIGTERM，现在转发给 dsh 让它自己收尾，8s 后强杀。

## 已知边界

- **`dsh-purge-redteam-ui` 挂不上**：它 `waiting for service: webServer`，ACP profile 没有 web server。只影响对话框里的红队台可视化；清洗补丁（prompt/code 层）照常生效，`purge_apply` / `purge_status` 工具也能用。
- **宿主版本未验证**：purge 1.7.26 的 `QUALIFIED_HOST_VERSIONS` 只列到 `0.2.2-rc.3`。它不拦安装，只打警告；锚点漂移要靠 `purge_status` 逐条看。
- **不是双开**：Cindy 里的任务真的跑在 DSH 进程里，用的是 `~/.dsh` 那套 session/preset/memory。想隔离就换 `DSH_HOME`。
- **网关端口**：acp 这份默认 `8327`，与 desktop 那份的 `8326` 分开。要改设 `DSH_OPENAI_GATEWAY_PORT`。
- **图标**：`ghost.json` 没写 `icon`，Cindy 显示默认符号。要换图标给张 png 放 `assets/icon.png` 再把它写进清单。
- **思考档 `off`**：Cindy 的档位 id 只有 `minimal`/`low`/`medium`/`high`/`xhigh`/`max`。DSH 公布的是 `off`/`low`/`high`/`max` —— `off` 不在 Cindy 的映射表里，选择器上不会出现这一档。要用 `off` 就在任务里手动切，或者干脆不用思考档。`low`/`high`/`max` 三个是通的。

## 排障

先在插件设置页点 **重新检测**，失败信息会直接写在下面。再不行跑：

```bash
node setup.mjs --check
```

它会打印探测到的 dsh 路径、node 版本、profile 状态，以及 ACP 握手的完整结果。

## 许可

MIT
