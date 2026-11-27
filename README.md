# teleagent-dashboard

TeleAgent 云电脑的**实例保活 + 一键打开云电脑 + 每日积分 + 电源管理 + 机器状态**控制台，为异地部署（Docker/NAS/VPS 或任意可访问平台的机器）设计。

## 功能

- 🔌 **实例保活（换票 + 官方心跳）**：每 5 分钟 `instance/connect` 换票，并同时发官方 `instance/refresh` / `heartbeat` 活跃信号（面板可见心跳轮数）；发现实例关机/排队时自动 `instance/start` **远程拉起**，排队中可一键 `instance/cancel` 取消
- 🚀 **一键打开云电脑**：页面按钮直达官方网页端（临时票据 URL，点击即用）
- 🎁 **每日积分**：自动/手动领取积分福利社 100 积分（平台 API，任意部署环境可用），状态实时展示
- ⚡ **电源管理**（均走平台接口，任意部署位置可用）：**重启云电脑**（`instance/restart`，与官方「恢复与重置」同一动作）、**重置云电脑服务**（`instance/rebuild`，页面二次确认+输入 RESET 后直调）、**平台服务状态**（`service/status`，10 分钟轮询）、**定时重启计划**（自动调 `instance/restart`）
- 🔑 **账号密码登录**：任意部署环境打开页面即可登录获取凭据（滑块验证码自动识别），登录态快过期时自动重登
- 🖥️ **机器状态**：CPU/内存/运行时长/凭据有效期
- 📢 **企微通知**：掉线/自动拉起/积分到账推送（webhook，带冷却去重）
- 📜 活动日志 + 领取时间/保活间隔设置

## 运行（任意平台）

```powershell
cd teleagent-dashboard
npm install          # 仅需 ws 一个依赖
node server.js       # 打开 http://127.0.0.1:8590 → 「🔑 账号登录」登录
```

登录后 JWT 落盘 `data/jwt.txt` 并自动接管凭据；重启后自动恢复（无需重复登录），登录态快过期时自动重登。

> 每日积分自动领取走平台 API（带 JWT 调 `checkTask`），任意部署环境可用；领取失败会通过企微通知提醒。

## Docker 部署（其他机器）

容器内无 Windows 客户端，**直接用页面登录即可**，无需任何 token 文件：

```powershell
# 1) 克隆仓库
git clone https://github.com/TimerDev/teleagent-dashboard.git
cd teleagent-dashboard
# 2) 启动
cp .env.example .env   # 首次部署必改：填 TA_PANEL_USER / TA_PANEL_PASSWORD（面板登录保护，公网/隧道暴露前必须）
docker compose up -d --build
# 3) 打开 http://<目标机IP>:8590 → 「🔑 账号登录」卡片 → 输入手机号+密码登录
```

> 面板登录密码不写在 `docker-compose.yml` 里（避免 `git pull` 冲突），统一由同目录 `.env`
> 或部署平台（Portainer / NAS 面板等）的 Environment variables 注入；`.env` 已被 .gitignore 排除。
> 修改 `.env` 后重新 `docker compose up -d` 即生效（配置变了会自动重建容器）。

> 基础镜像默认走 `docker.m.daocloud.io/library/node:20-alpine`（DaoCloud 公共加速，国内直拉）。
> 若构建机可以直连 Docker Hub 或想换镜像源，加 build 参数即可：
> `docker compose build --build-arg NODE_IMAGE=node:20-alpine`（或替换为任何可达的 node:20-alpine 镜像地址）。
> npm 源也固定为 npmmirror，无需外网访问 Docker Hub / npm registry。

登录后 JWT 写入容器内 `data/jwt.txt`（挂载卷持久化），工具自动接管并按 `reloginDays` 自动重登续期，无需人工维护。

> 每日积分领取走平台 API（带 JWT 调 `checkTask`），Docker 下同样可用（无客户端依赖），“立即领取”随时可点。

## 安全说明

- JWT/密码只保存在本机 `data/` 目录（密码为 AES-256-GCM 密文，密钥在 `data/.secret`），`data/` 已被 .gitignore 排除；控制台默认只监听 127.0.0.1
- 密码明文仅在登录瞬间存在于内存，接口不回显、配置不可外部写入
- 重启/重置均走官方接口（`instance/restart` / `instance/rebuild`），重置需页面二次确认+输入 RESET
- **面板自带登录页（可选）**：未登录访问自动跳到内置登录页（深色风格，错误提示/摇动反馈）；验证通过后签发 HttpOnly 会话 Cookie（7 天，改密码即全部失效），期间免重复输入；Basic 照旧支持（curl/脚本带 `-u` 即可）；带节流（10 分钟内连续错 8 次锁定）
  - Docker：同目录 `.env` 填 `TA_PANEL_USER` / `TA_PANEL_PASSWORD`（或部署平台的 Environment variables），`docker compose up -d` 生效；勿改 `docker-compose.yml`，`git pull` 会冲突
  - 本机：同上环境变量，或 `data/config.json` 写 `{ "panel": { "pass_hash": "<sha256(\"user:密码\") 的 hex>" } }`
  - 登录页默认不显示用户名（需在登录页露出提示时设 `TA_PANEL_HINT=1`）；未认证时 API 一律 401，不会重定向泄露入口
  - 公网暴露建议三层叠加：边缘身份（如 Cloudflare Access）+ 面板密码 + origin 只绑回环（`127.0.0.1:8590:8590`）
- 未开启 Basic Auth 时，任何能访问面板的人可调用 `/api/desktop/open` 拿到进入云电脑的临时票据 URL，请勿裸露

## 配置（data/config.json）

| 键 | 说明 | 默认 |
|---|---|---|
| `auth.account / auth.passwordEnc` | 登录账号与密码密文（仅页面登录写入，不可外部配置） | 空 |
| `auth.autoRelogin / auth.reloginDays` | 登录态剩余不足 N 天时自动重登 | true / 7 |
| `keepalive.enabled` | 保活开关 | true |
| `keepalive.mode` | 保活模式（ticket=换票不占位；claim 暂未实现） | ticket |
| `keepalive.refreshSec` | 换票间隔秒数（最小 60） | 300 |
| `notify.enabled / notify.wecomWebhook` | 企微推送 | false / 空 |
| `panel.pass_hash` | 面板 Basic Auth（sha256("user:密码") 的 hex；不设则不启用，优先级：env `TA_PANEL_PASSWORD_HASH` > `TA_PANEL_PASSWORD` > 此处） | 空 |
| `points.claim_time` | 每日领取时间（窗口中心） | 08:05 |
| `points.jitter_minutes` | 领取时间随机浮动分钟数：0=固定；60 表示以 claim_time 为中心、前后各 1 小时（如 08:05 → 07:05–09:05 之间随机）；上限 180 | 60 |
| `points.catchup_on_start` | 启动时补领 | true |
| `power.restart_plan` | 定时重启计划：enabled / mode（daily,weekly）/ time / weekday(0=周日)；面板可配，自动调平台 `instance/restart` 重启云电脑；领取进行中自动跳过 | false / daily / 04:30 / 0 |

> ⚠️ **重启云电脑**：面板按钮与定时重启计划均调用平台接口 `POST /teleagent-manager/v1/instance/restart`（body `{"id":"<实例id>"}`，与官方设置页「重启云电脑」完全一致）——任意部署位置可用，不重装、不影响数据，服务随系统自动启动，约 1 分钟恢复。
> 重置云电脑服务走 `instance/rebuild`（需在面板二次确认并输入 RESET 才会执行），会清系统盘安装的软件与数据、历史任务/工作空间/个人设置保留，约 2 分钟。
>
> 🔐 **首次部署必配面板账号密码**：`.env` 里设 `TA_PANEL_USER` + `TA_PANEL_PASSWORD`（或 `TA_PANEL_PASSWORD_HASH`，即 sha256("user:密码") 的 hex，二选一）——这是打开面板时的登录凭据；公网/隧道暴露前必须设置，否则任何能访问面板的人可调用 `/api/desktop/open` 拿到进入云电脑的临时票据 URL。

## 多账号管理

一个面板可以同时挂多个 TeleAgent 账号，每个账号独立保活、独立领积分、独立定时重启，互不影响。

- **添加**：页面顶部「➕ 添加账号」填 账号 + 密码 + 标签（可选），提交后自动走完整登录流（含滑块校验）并开始保活；失败时账号仍会保留，可改密码后重试「续期/重新登录」。
- **卡片**：每个账号一张卡，展示 云电脑状态 / 换票轮数 / 心跳 / 积分 / 下次领取 / 凭据有效期 / 定时重启，按钮包括 打开云电脑、暂停-恢复保活、立即保活、立即领积分、重启云电脑、重置服务、续期、设置、清除登录、删除账号。
- **设置**（每账号独立）：保活间隔（秒）、每日领取时间与随机浮动分钟数、自动重登开关与天数、定时重启计划（每日 / 每周 + 时间）。
- **通知**：企微 webhook 全局一份，推送标题自动带账号标签（如 `[主号] 云电脑掉线，正在自动拉起`），冷却去重按账号分别计算。

数据布局（`data/` 已在 `.gitignore` 中，不会入库）：

```
data/accounts.json                 账号索引（id / 标签 / 账号名 / 创建时间）
data/accounts/<id>/config.json     该账号的密码密文 + 保活/积分/重启计划
data/accounts/<id>/jwt.txt         operationToken
data/accounts/<id>/.secret         密码密文的 AES 密钥
data/accounts/<id>/state.json      领取记录（今日是否已领）
```

老版本的单账号配置首次启动会自动迁移：`data/config.json` 里的账号密码密文、`data/jwt.txt`、`data/.secret`、`data/state.json` 会被搬进 `data/accounts/<新 id>/`，**不需要重新登录**，当天的领取记录也保留。

账号级 API（供脚本调用）：

```
GET    /api/status                      所有账号状态（含 accounts[] 数组）
GET    /api/accounts                    账号列表
POST   /api/accounts                    添加账号 {account,password,label?}
DELETE /api/accounts/:id                删除账号（连同其凭据目录）
PATCH  /api/accounts/:id                改配置 {label?,keepalive?,points?,auth?,power?}
POST   /api/accounts/:id/login          重新登录 {account?,password}
POST   /api/accounts/:id/relogin        用已存密码续期
POST   /api/accounts/:id/logout         清除该账号 JWT 与密码
POST   /api/accounts/:id/keepalive/toggle|reconnect
POST   /api/accounts/:id/desktop/open   取该账号的云电脑入口票据
POST   /api/accounts/:id/points/claim|refresh
POST   /api/accounts/:id/power/restart|rebuild|cancel
GET    /api/accounts/:id/service-status
```

> 多账号并发登录时平台侧有滑块风控，建议逐个添加（每个账号登录之间间隔几十秒），避免同一 IP 高频过验证码。
