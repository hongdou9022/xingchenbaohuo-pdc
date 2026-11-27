// teleagent-dashboard — 多账号保活 + 每日积分 + 电源管理 + 机器状态
// 面向 TeleAgent 平台（agent.teleai.com.cn）。
// 架构：每个账号一套独立运行时（凭据 / 保活 / 积分 / 电源），见 lib/manager.js。
// 凭据：页面「账号登录」换取 operationToken，落盘 data/accounts/<id>/jwt.txt；密码 AES-256-GCM 密文存配置。
// 用法：node server.js （端口 8590，配置见 data/config.json 与 data/accounts/*）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const SysMon = require('./lib/sysmon');
const Log = require('./lib/log');
const Notifier = require('./lib/notify');
const PanelAuth = require('./lib/panelauth');
const Manager = require('./lib/manager');

const ROOT = __dirname;
const DATA_DIR = process.env.TA_DATA_DIR || path.join(ROOT, 'data');
const PORT = parseInt(process.env.PORT || '8590', 10);

fs.mkdirSync(DATA_DIR, { recursive: true });

const log = new Log(DATA_DIR);
const config = loadConfig();
const notifier = new Notifier(config, log);
const sysmon = new SysMon();
const panelAuth = new PanelAuth(config, log);
const manager = new Manager({ dataDir: DATA_DIR, globalConfig: config, log, notifier });

// ---------- 配置（全局：通知 / 端口 / 平台地址；账号级配置在各账号目录） ----------
function loadConfig() {
  const def = {
    port: PORT,
    // 账号级默认值（新建账号时继承，之后可在面板里单独改）
    auth: { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 },
    keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 },
    points: { claim_time: '08:05', catchup_on_start: true, poll_minutes: 10, jitter_minutes: 60 },
    power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
    // 通知（企业微信 webhook，掉线/拉起/积分事件推送；多账号共用，标题带账号标签）
    notify: { enabled: false, wecomWebhook: '', cooldownMin: 30 },
    // 平台
    api_base: 'https://agent.teleai.com.cn/superCowork/sapi',
  };
  const fp = path.join(DATA_DIR, 'config.json');
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch {}
  const merged = deepMerge(def, cur);
  fs.writeFileSync(fp, JSON.stringify(merged, null, 2));
  merged._file = fp;
  return merged;
}

function deepMerge(a, b) {
  const out = Array.isArray(a) ? [...a] : { ...a };
  if (!b || typeof b !== 'object') return out;
  for (const k of Object.keys(b)) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) {
      out[k] = deepMerge(a[k], b[k]);
    } else if (b[k] !== undefined) {
      out[k] = b[k];
    }
  }
  return out;
}

// ---------- 状态聚合 ----------
function status() {
  const accounts = manager.statuses();
  const first = accounts[0] || null;
  return {
    time: new Date().toISOString(),
    system: sysmon.snapshot(),
    notify: {
      enabled: !!(config.notify && config.notify.enabled && config.notify.wecomWebhook),
      has_webhook: !!(config.notify && config.notify.wecomWebhook),
    },
    accounts,
    defaults: {
      claim_time: (config.points && config.points.claim_time) || '08:05',
      refresh_sec: (config.keepalive && config.keepalive.refreshSec) || 300,
    },
    // 兼容旧版单账号前端/脚本：映射到第一个账号
    auth: first ? first.auth : null,
    keepalive: first ? first.keepalive : null,
    points: first ? first.points : null,
    power: first ? first.power : null,
    scheduler: first ? first.scheduler : null,
  };
}

async function readBody(req) {
  let body = '';
  for await (const c of req) body += c;
  if (!body) return {};
  try { return JSON.parse(body); } catch { throw new Error('请求格式不对'); }
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // 登录页不走鉴权（静态页 + 提交到 /api/panel/login 换会话 Cookie）
  if (req.method === 'GET' && (url.pathname === '/login' || url.pathname === '/login.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'login.html')));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/panel/login') {
    let b = {};
    try { b = await readBody(req); } catch { return json(res, { ok: false, error: '请求格式不对' }, 400); }
    const r = panelAuth.verifyLogin(b.user, b.password);
    if (!r.ok) {
      log.warn('PanelAuth', `面板登录失败：${r.error}`);
      return json(res, { ok: false, error: r.error }, 401);
    }
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    log.info('PanelAuth', '面板登录成功（会话 Cookie 已签发，7 天有效）');
    json(res, { ok: true });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/panel/logout') {
    res.setHeader('set-cookie', panelAuth.clearCookie(req));
    json(res, { ok: true });
    return;
  }
  if (!panelAuth.check(req, res)) return;

  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') return json(res, status());
    if (req.method === 'GET' && url.pathname === '/api/logs') return json(res, log.tail(200));

    // ---------- 账号集合 ----------
    if (req.method === 'GET' && url.pathname === '/api/accounts') {
      return json(res, { ok: true, accounts: manager.statuses() });
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts') {
      const b = await readBody(req);
      if (!b.account || !b.password) return json(res, { ok: false, error: '账号和密码都要填' }, 400);
      try {
        const r = await manager.addAndLogin({ account: b.account, password: b.password, label: b.label, remember: b.remember });
        if (!r.ok) return json(res, r, 400);
        return json(res, r);
      } catch (e) {
        log.error('Manager', `添加账号失败（${b.account}）：${e.message}`);
        return json(res, { ok: false, error: e.message }, 400);
      }
    }

    // ---------- 单账号操作 /api/accounts/:id/... ----------
    const m = url.pathname.match(/^\/api\/accounts\/([^/]+)(\/.*)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const rest = m[2] || '';
      const ctx = manager.get(id);
      if (!ctx) return json(res, { ok: false, error: '账号不存在或已删除' }, 404);

      if (req.method === 'DELETE' && rest === '') {
        manager.remove(id);
        return json(res, { ok: true });
      }
      if (req.method === 'PATCH' && rest === '') {
        const b = await readBody(req);
        return json(res, manager.updateConfig(id, b));
      }

      if (req.method === 'POST' && rest === '/login') {
        const b = await readBody(req);
        try {
          return json(res, await manager.login(id, b));
        } catch (e) {
          ctx.log.error('Login', `登录失败：${e.message}`);
          return json(res, { ok: false, error: e.message }, 400);
        }
      }
      if (req.method === 'POST' && rest === '/relogin') {
        try { return json(res, await manager.relogin(id)); } catch (e) { return json(res, { ok: false, error: e.message }, 400); }
      }
      if (req.method === 'POST' && rest === '/logout') {
        return json(res, await manager.logout(id));
      }
      if (req.method === 'POST' && rest === '/keepalive/toggle') {
        return json(res, manager.toggleKeepalive(id));
      }
      if (req.method === 'POST' && rest === '/keepalive/reconnect') {
        return json(res, await manager.reconnect(id));
      }
      if (req.method === 'POST' && rest === '/desktop/open') {
        try {
          return json(res, { ok: true, url: await manager.openUrl(id) });
        } catch (e) {
          return json(res, { ok: false, error: e.message }, 500);
        }
      }
      if (req.method === 'POST' && rest === '/points/claim') {
        return json(res, await manager.claim(id, 'manual'));
      }
      if (req.method === 'POST' && rest === '/points/refresh') {
        return json(res, await manager.refreshPoints(id));
      }
      if (req.method === 'POST' && rest === '/power/restart') {
        if (!ctx.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await manager.restart(id)); } catch (e) {
          ctx.log.error('Power', `平台重启失败: ${e.message}`);
          return json(res, { ok: false, error: e.message }, 500);
        }
      }
      if (req.method === 'POST' && rest === '/power/rebuild') {
        if (String(url.searchParams.get('confirm') || '') !== 'RESET') {
          return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
        }
        if (!ctx.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await manager.rebuild(id)); } catch (e) {
          ctx.log.error('Power', `平台重置失败: ${e.message}`);
          return json(res, { ok: false, error: e.message }, 500);
        }
      }
      if (req.method === 'POST' && rest === '/power/cancel') {
        if (!ctx.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await manager.cancel(id)); } catch (e) {
          return json(res, { ok: false, error: e.message }, 500);
        }
      }
      if (req.method === 'GET' && rest === '/service-status') {
        try { return json(res, await manager.serviceStatus(id)); } catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }
      return json(res, { ok: false, error: '未知操作' }, 404);
    }

    // ---------- 通知 ----------
    if (req.method === 'POST' && url.pathname === '/api/notify') {
      const patch = await readBody(req);
      config.notify = deepMerge(config.notify || {}, patch);
      fs.writeFileSync(config._file, JSON.stringify({ ...config, _file: undefined }, null, 2));
      notifier.reset();
      return json(res, { ok: true, notify: { enabled: config.notify.enabled, has_webhook: !!config.notify.wecomWebhook } });
    }
    if (req.method === 'POST' && url.pathname === '/api/notify/test') {
      const r = await notifier.send('测试通知', `来自 teleagent-dashboard\n时间：${new Date().toLocaleString('zh-CN')}`);
      return json(res, r.ok ? { ok: true } : { ok: false, error: r.error || '未配置 webhook' }, r.ok ? 200 : 400);
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  } catch (e) {
    json(res, { error: String((e && e.message) || e) }, 500);
  }
});

function json(res, obj, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// ---------- 启动 ----------
const HOST = process.env.TA_HOST || '127.0.0.1';
server.listen(PORT, HOST, async () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
  log.info('System', `teleagent-dashboard 已就绪: http://${shown}:${PORT}`);
  if (panelAuth.enabled) log.info('System', `面板登录保护已开启（用户 ${panelAuth.user}）`);
  else log.warn('System', '面板登录保护未开启（未设 TA_PANEL_PASSWORD）——仅建议本机 127.0.0.1 使用');
  try { await manager.init(); } catch (e) { log.error('Manager', `初始化失败: ${e.message}`); }
});

process.on('SIGINT', () => { try { manager.shutdown(); } catch {} process.exit(0); });
process.on('SIGTERM', () => { try { manager.shutdown(); } catch {} process.exit(0); });
