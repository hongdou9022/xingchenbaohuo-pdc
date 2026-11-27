// 多账号管理：每个账号独立一套 Auth / Api / KeepAlive / Scheduler / Power
// 数据布局：
//   data/accounts.json                 账号索引（id / 标签 / 账号名 / 创建时间）
//   data/accounts/<id>/config.json     该账号的密码密文 + 保活/积分/重启计划配置
//   data/accounts/<id>/jwt.txt         该账号的 operationToken
//   data/accounts/<id>/.secret         该账号密码密文的 AES 密钥
//   data/accounts/<id>/state.json      该账号的领取记录
// 迁移：老版单账号配置（data/config.json + data/jwt.txt + data/.secret）首次启动自动搬进账号目录，
//       不需要重新登录。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Auth = require('./auth');
const Login = require('./login');
const Api = require('./api');
const KeepAlive = require('./keepalive');
const Power = require('./power');
const Scheduler = require('./scheduler');

class Manager {
  constructor({ dataDir, globalConfig, log, notifier }) {
    this.dataDir = dataDir;
    this.global = globalConfig;
    this.log = log;
    this.notifier = notifier;
    this.dir = path.join(dataDir, 'accounts');
    this.file = path.join(dataDir, 'accounts.json');
    this.ctxs = new Map(); // id -> ctx
    fs.mkdirSync(this.dir, { recursive: true });
  }

  // ---------- 索引 ----------
  loadIndex() {
    let idx = null;
    try { idx = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { idx = null; }
    if (!idx || !Array.isArray(idx.accounts)) idx = { accounts: [] };
    return idx;
  }

  saveIndex() {
    const accounts = [...this.ctxs.values()].map((c) => ({
      id: c.id,
      label: c.label,
      account: c.config.auth.account || '',
      created_at: c.createdAt,
    }));
    try {
      fs.writeFileSync(this.file, JSON.stringify({ accounts }, null, 2));
    } catch (e) {
      this.log.error('Manager', `账号索引落盘失败: ${e.message}`);
    }
  }

  // 老版单账号 → 迁移成账号目录（幂等：只在 accounts.json 不存在时执行）
  migrateLegacy() {
    const legacyCfg = this.global;
    const acc = (legacyCfg.auth && legacyCfg.auth.account) || '';
    const hasJwt = fs.existsSync(path.join(this.dataDir, 'jwt.txt'));
    const hasSecret = fs.existsSync(path.join(this.dataDir, '.secret'));
    if (!acc && !hasJwt) return null;

    const id = 'acc_' + crypto.randomBytes(5).toString('hex');
    const dir = path.join(this.dir, id);
    fs.mkdirSync(dir, { recursive: true });

    // 密钥、票据、领取记录都要搬过去，否则已保存密码解不开、需要重新登录
    for (const name of ['.secret', 'jwt.txt', 'state.json']) {
      const src = path.join(this.dataDir, name);
      if (fs.existsSync(src)) {
        try { fs.renameSync(src, path.join(dir, name)); } catch (e) { this.log.warn('Manager', `迁移 ${name} 失败: ${e.message}`); }
      }
    }

    const perCfg = {
      auth: {
        account: acc,
        passwordEnc: (legacyCfg.auth && legacyCfg.auth.passwordEnc) || '',
        autoRelogin: (legacyCfg.auth && legacyCfg.auth.autoRelogin) !== false,
        reloginDays: (legacyCfg.auth && legacyCfg.auth.reloginDays) || 7,
      },
      keepalive: Object.assign({ enabled: true, mode: 'ticket', refreshSec: 300 }, legacyCfg.keepalive || {}),
      points: Object.assign({ claim_time: '08:05', catchup_on_start: true, poll_minutes: 10, jitter_minutes: 60 }, legacyCfg.points || {}),
      power: Object.assign({ restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } }, legacyCfg.power || {}),
      api_base: legacyCfg.api_base,
    };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(perCfg, null, 2));
    // 迁移后清掉全局配置里的旧凭据，避免同一份密码密文在两处残留
    try {
      legacyCfg.auth = { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 };
      if (legacyCfg._file) fs.writeFileSync(legacyCfg._file, JSON.stringify({ ...legacyCfg, _file: undefined }, null, 2));
    } catch {}
    return { id, label: acc || '默认账号', account: acc, created_at: new Date().toISOString() };
  }

  // ---------- 账号上下文 ----------
  defaultAccountConfig(entry) {
    const g = this.global;
    return {
      auth: {
        account: entry.account || '',
        passwordEnc: '',
        autoRelogin: true,
        reloginDays: 7,
      },
      keepalive: Object.assign({ enabled: true, mode: 'ticket', refreshSec: 300 }, g.keepalive || {}),
      points: Object.assign({ claim_time: '08:05', catchup_on_start: true, poll_minutes: 10, jitter_minutes: 60 }, g.points || {}),
      power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
      api_base: g.api_base,
    };
  }

  buildCtx(entry, perCfg) {
    const dir = path.join(this.dir, entry.id);
    fs.mkdirSync(dir, { recursive: true });
    const cfgFile = path.join(dir, 'config.json');
    const config = perCfg || this.defaultAccountConfig(entry);
    config._file = cfgFile;
    try { fs.writeFileSync(cfgFile, JSON.stringify({ ...config, _file: undefined }, null, 2)); } catch {}

    const label = entry.label || entry.account || entry.id;
    const prefix = `[${label}] `;
    const log = {
      info: (s, m) => this.log.info(s, prefix + m),
      warn: (s, m) => this.log.warn(s, prefix + m),
      error: (s, m) => this.log.error(s, prefix + m),
    };
    const notifier = {
      send: (t, c) => this.notifier.send(t, c),
      event: (key, title, content, cd) => this.notifier.event(`${entry.id}:${key}`, `[${label}] ${title}`, content, cd),
    };

    const login = new Login(dir, log);
    const auth = new Auth(config, log, login);
    const api = new Api(auth, config, log);
    const ka = new KeepAlive(auth, config, log, notifier);
    const power = new Power(config, log, notifier, ka);
    const scheduler = new Scheduler({ config, log, api, ka, power, notifier });
    power.setBusyCheck(() => scheduler.running);

    const ctx = {
      id: entry.id,
      label,
      createdAt: entry.created_at || new Date().toISOString(),
      dir,
      log,
      notifier,
      login,
      auth,
      api,
      ka,
      power,
      scheduler,
      config,
      svcTimer: null,
    };

    auth.onToken((jwt) => {
      api.bindToken(jwt);
      ka.bindToken(jwt);
      if (process.env.TA_OFFLINE === '1') return; // 离线自检：只加载凭据，不连平台
      if (config.keepalive.enabled) ka.start(jwt);
      api.refreshPoints().catch(() => {});
      scheduler.start();
      ka.pollServiceStatus().catch(() => {});
      if (ctx.svcTimer) clearInterval(ctx.svcTimer);
      ctx.svcTimer = setInterval(() => { ka.pollServiceStatus().catch(() => {}); }, 10 * 60 * 1000);
      ctx.svcTimer.unref && ctx.svcTimer.unref();
    });

    return ctx;
  }

  async init() {
    const idx = this.loadIndex();
    let entries = idx.accounts;
    if (!entries.length) {
      const legacy = this.migrateLegacy();
      if (legacy) {
        entries = [legacy];
        this.log.info('Manager', `已把原单账号（${legacy.label}）迁移为多账号结构`);
      }
    }
    for (const entry of entries) {
      let perCfg = null;
      try { perCfg = JSON.parse(fs.readFileSync(path.join(this.dir, entry.id, 'config.json'), 'utf8')); } catch {}
      const ctx = this.buildCtx(entry, perCfg);
      this.ctxs.set(entry.id, ctx);
      ctx.auth.init().catch((e) => ctx.log.error('Auth', `初始化失败: ${e.message}`));
      try { ctx.power.applyPlan(ctx.config.power.restart_plan); } catch {}
    }
    this.saveIndex();
    this.log.info('Manager', `账号管理已就绪，共 ${this.ctxs.size} 个账号`);
  }

  // ---------- 查询 ----------
  list() { return [...this.ctxs.values()]; }

  get(id) { return this.ctxs.get(id) || null; }

  statusOf(ctx) {
    const a = ctx.auth.status();
    return {
      id: ctx.id,
      label: ctx.label,
      created_at: ctx.createdAt,
      account_masked: a.account_masked || mask(ctx.config.auth.account || ''),
      auth: a,
      keepalive: ctx.ka.status(),
      points: ctx.api.pointsSnapshot(),
      power: ctx.power.status(),
      scheduler: ctx.scheduler.status(),
    };
  }

  statuses() { return this.list().map((c) => this.statusOf(c)); }

  // ---------- 增删 ----------
  add({ account, password, label, remember = true }) {
    if (!account || !password) throw new Error('账号和密码都要填');
    const id = 'acc_' + crypto.randomBytes(5).toString('hex');
    const entry = {
      id,
      label: String(label || '').trim() || String(account).trim(),
      account: String(account).trim(),
      created_at: new Date().toISOString(),
    };
    const ctx = this.buildCtx(entry, null);
    this.ctxs.set(id, ctx);
    this.saveIndex();
    ctx.auth.init().catch((e) => ctx.log.error('Auth', e.message));
    return ctx;
  }

  async addAndLogin({ account, password, label, remember }) {
    const ctx = this.add({ account, password, label, remember });
    try {
      const r = await ctx.auth.loginAndStore(account, password, { remember: remember !== false });
      this.saveIndex();
      ctx.log.info('Manager', '账号已加入并登录成功');
      return { ok: true, id: ctx.id, ...r };
    } catch (e) {
      ctx.log.error('Login', `首次登录失败：${e.message}`);
      return { ok: false, id: ctx.id, error: e.message };
    }
  }

  remove(id) {
    const ctx = this.get(id);
    if (!ctx) throw new Error('账号不存在');
    this.destroyCtx(ctx);
    this.ctxs.delete(id);
    this.saveIndex();
    try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
    this.log.info('Manager', `账号 ${ctx.label} 已删除（目录与凭据一并清除）`);
    return { ok: true };
  }

  destroyCtx(ctx) {
    try { ctx.ka.stop(); } catch {}
    try { if (ctx.svcTimer) clearInterval(ctx.svcTimer); } catch {}
    try { if (ctx.scheduler.timer) clearTimeout(ctx.scheduler.timer); } catch {}
    try { if (ctx.scheduler.pollTimer) clearInterval(ctx.scheduler.pollTimer); } catch {}
    try { if (ctx.power.planTimer) clearInterval(ctx.power.planTimer); } catch {}
    try { if (ctx.auth.timer) clearInterval(ctx.auth.timer); } catch {}
  }

  // ---------- 登录 ----------
  async login(id, { account, password, remember }) {
    const ctx = this.need(id);
    const acc = String(account || ctx.config.auth.account || '').trim();
    if (!acc || !password) throw new Error('账号和密码都要填');
    const r = await ctx.auth.loginAndStore(acc, password, { remember: remember !== false });
    ctx.label = ctx.label || acc;
    this.saveIndex();
    return { ok: true, id, ...r };
  }

  async relogin(id) { return this.need(id).auth.reloginSaved(); }

  async logout(id) {
    const ctx = this.need(id);
    const r = await ctx.auth.clearLogin();
    try { ctx.ka.stop(); } catch {}
    this.saveIndex();
    return r;
  }

  // ---------- 保活 ----------
  toggleKeepalive(id) {
    const ctx = this.need(id);
    const r = ctx.ka.toggle();
    ctx.config.keepalive.enabled = r.enabled;
    this.persist(ctx);
    return r;
  }

  reconnect(id) { return this.need(id).ka.reconnect(); }

  openUrl(id) { return this.need(id).ka.freshConnectUrl(); }

  restart(id) { return this.need(id).ka.platformRestart(); }

  rebuild(id) { return this.need(id).ka.platformRebuild(); }

  cancel(id) { return this.need(id).ka.platformCancel(); }

  serviceStatus(id) { return this.need(id).ka.pollServiceStatus(); }

  // ---------- 积分 ----------
  claim(id, source = 'manual') { return this.need(id).scheduler.triggerClaim(source); }

  refreshPoints(id) { return this.need(id).api.refreshPoints(); }

  // ---------- 配置 ----------
  updateConfig(id, patch = {}) {
    const ctx = this.need(id);
    const cfg = ctx.config;
    if (patch.label != null) {
      ctx.label = String(patch.label).trim() || ctx.label;
    }
    if (patch.keepalive && typeof patch.keepalive === 'object') {
      if (typeof patch.keepalive.enabled === 'boolean') cfg.keepalive.enabled = patch.keepalive.enabled;
      if (patch.keepalive.refreshSec != null) {
        cfg.keepalive.refreshSec = Math.max(60, parseInt(patch.keepalive.refreshSec, 10) || 300);
        ctx.ka.refreshSec = cfg.keepalive.refreshSec;
      }
    }
    if (patch.points && typeof patch.points === 'object') {
      let resched = false;
      if (/^\d{2}:\d{2}$/.test(String(patch.points.claim_time || ''))) {
        cfg.points.claim_time = String(patch.points.claim_time);
        resched = true;
      }
      if (patch.points.jitter_minutes != null) {
        const j = parseInt(patch.points.jitter_minutes, 10);
        cfg.points.jitter_minutes = Number.isNaN(j) ? 60 : Math.max(0, Math.min(180, j));
        ctx.scheduler.jitterMin = cfg.points.jitter_minutes;
        resched = true;
      }
      if (typeof patch.points.catchup_on_start === 'boolean') cfg.points.catchup_on_start = patch.points.catchup_on_start;
      if (patch.points.poll_minutes != null) cfg.points.poll_minutes = Math.max(2, parseInt(patch.points.poll_minutes, 10) || 10);
      if (resched) ctx.scheduler.reschedule();
    }
    if (patch.auth && typeof patch.auth === 'object') {
      if (typeof patch.auth.autoRelogin === 'boolean') cfg.auth.autoRelogin = patch.auth.autoRelogin;
      if (patch.auth.reloginDays != null) cfg.auth.reloginDays = Math.max(1, parseInt(patch.auth.reloginDays, 10) || 7);
    }
    if (patch.power && patch.power.restart_plan && typeof patch.power.restart_plan === 'object') {
      const rp = patch.power.restart_plan;
      cfg.power.restart_plan = Power.normalizePlan({
        enabled: !!rp.enabled,
        mode: rp.mode,
        time: rp.time,
        weekday: rp.weekday,
      });
      ctx.power.applyPlan(cfg.power.restart_plan);
    }
    this.persist(ctx);
    this.saveIndex();
    return { ok: true, account: this.statusOf(ctx) };
  }

  persist(ctx) {
    try {
      fs.writeFileSync(ctx.config._file, JSON.stringify({ ...ctx.config, _file: undefined }, null, 2));
    } catch (e) {
      ctx.log.error('Manager', `配置落盘失败: ${e.message}`);
    }
  }

  need(id) {
    const ctx = this.get(id);
    if (!ctx) throw new Error('账号不存在或已删除');
    return ctx;
  }

  shutdown() {
    for (const ctx of this.ctxs.values()) this.destroyCtx(ctx);
  }
}

function mask(acc) {
  if (!acc) return '';
  if (/^\d{11}$/.test(acc)) return acc.slice(0, 3) + '****' + acc.slice(7);
  return acc.length > 4 ? acc.slice(0, 2) + '***' + acc.slice(-1) : acc;
}

module.exports = Manager;
