// 设置：合并「profile patch 配置」与「本机 credentials.json」，token 优先读本机。
//
// 为什么 token 不写 cordis.patch.yml：patch 是明文、会进 git/快照。
// 本机 credentials.json（600 权限）才是授权码的家。patch 里只放非敏感项。

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, resolveDataDir, buildPaths, ensureDirs } from './paths.js';
import { maskEmail } from './log.js';

/** 已知邮箱服务商的默认服务器（界面上可改）。 */
export const PRESETS = Object.freeze({
  qq: { imapHost: 'imap.qq.com', imapPort: 993, smtpHost: 'smtp.qq.com', smtpPort: 465, title: 'QQ 邮箱' },
  '163': { imapHost: 'imap.163.com', imapPort: 993, smtpHost: 'smtp.163.com', smtpPort: 465, title: '网易 163' },
  '126': { imapHost: 'imap.126.com', imapPort: 993, smtpHost: 'smtp.126.com', smtpPort: 465, title: '网易 126' },
  yeah: { imapHost: 'imap.yeah.net', imapPort: 993, smtpHost: 'smtp.yeah.net', smtpPort: 465, title: '网易 yeah' },
  custom: { imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 465, title: '自定义' },
});

/**
 * 界面上「运行参数」卡片会展示、且可能被 patch/override 影响的键。
 * 仅用于 sources() 标注来源，不参与取值。
 */
export const KNOWN_CONFIG_KEYS = Object.freeze([
  'storageKind',
  'baiduAppName',
  'folderPrefix',
  'preset',
  'imapHost',
  'imapPort',
  'volumeGapMs',
  'archiveLevel',
  'lockTtlMs',
  'lockHeartbeatMs',
  'capacityBytes',
  'keepPrevDefault',
  'readOnly',
  'logLevel',
]);

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 把压缩级别收敛到 zip.js 接受的 0–9 整数区间。
 *
 * 为什么要 clamp 而不是抛错：配置是用户手写的，`level: "1"`、`level: 1.5`、
 * `level: 10` 这类都很常见。为一个可自愈的笔误让整次同步失败不值得，
 * 收敛到最近合法值并继续跑更符合预期。
 */
function clampLevel(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULTS.archiveLevel;
  return Math.min(9, Math.max(0, Math.round(n)));
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * @param rawConfig  来自 cordis.patch.yml 的 config（非敏感项）
 */
export function createSettings(rawConfig = {}, { env = process.env, logger } = {}) {
  const dataDir = rawConfig.dataDir || resolveDataDir(env);
  const paths = buildPaths(dataDir);
  ensureDirs(paths);

  const patch = rawConfig || {};

  /**
   * 运行期覆盖（runtime override）。
   *
   * 为什么需要：storageKind 之类原本只在 apply() 时从 cordis.patch.yml 读一次，
   * 想切后端必须重启 DSH。这里把「用户上次在界面上选的后端」存成本机覆盖，
   * 优先级高于 patch —— 于是界面能即时切换，重启后也还记得。
   *
   * ⚠️ 只允许覆盖**非敏感、纯本机偏好**的键。凭据仍然只走 credentials.json。
   *    之所以不写进 patch：patch 是明文且进 git，不该被运行时改写。
   */
  const OVERRIDE_FILE = path.join(dataDir, 'runtime-override.json');
  const OVERRIDABLE = new Set(['storageKind', 'baiduAppName', 'folderPrefix']);

  function readOverride() {
    try {
      const v = JSON.parse(fs.readFileSync(OVERRIDE_FILE, 'utf8'));
      if (!v || typeof v !== 'object') return {};
      const out = {};
      for (const k of OVERRIDABLE) {
        if (v[k] !== undefined && v[k] !== null && v[k] !== '') out[k] = v[k];
      }
      return out;
    } catch {
      return {};
    }
  }

  let overrideCache = readOverride();

  function readCredFile() {
    const v = readJsonSafe(paths.credentials);
    if (!v || typeof v !== 'object') return null;
    const account = typeof v.account === 'string' ? v.account.trim() : '';
    const token = typeof v.token === 'string' ? v.token.trim() : '';
    const baidu = v.baidu && typeof v.baidu === 'object' ? v.baidu : null;

    // 只要文件里有 baidu 段就返回它 —— 不能要求 baidu.accessToken 存在。
    // 
    // ⚠️ 这里踩过坑：原来写成 `if (baidu?.accessToken)`，导致「只填了 AppKey、
    //    还没走 OAuth 授权」这个**首次使用必经状态**下，baidu 对象被整个丢弃，
    //    读回来的 appKey 变成空，用户填了也白填、授权按钮永远是灰的。
    const hasBaidu = baidu && Object.keys(baidu).length > 0;

    if (hasBaidu || (!account && !token)) {
      return { account, token, baidu: baidu || {} };
    }
    return { account, token, baidu: {} };
  }

  let credCache = readCredFile();
  let credMtime = 0;
  try {
    credMtime = fs.statSync(paths.credentials).mtimeMs;
  } catch {
    credMtime = 0;
  }

  function refreshCred() {
    let mtime = 0;
    try {
      mtime = fs.statSync(paths.credentials).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (mtime !== credMtime) {
      credMtime = mtime;
      credCache = readCredFile();
    }
    return credCache;
  }

  /**
   * 取值优先级：**运行期覆盖 > patch > 默认值**。
   * 覆盖是「用户上次在界面上选的」，理应盖过静态配置——
   * 否则界面上切了后端，重启又被 patch 打回去，行为很怪。
   */
  function pick(name, fallback) {
    const ov = overrideCache[name];
    if (ov !== undefined && ov !== null && ov !== '') return ov;
    const v = patch[name];
    return v === undefined || v === null || v === '' ? fallback : v;
  }

  return {
    paths,
    dataDir,

    /** 完整设置（含脱敏后的账号信息，token 不返回给界面）。 */
    snapshot() {
      const cred = refreshCred();
      const presetKey = pick('preset', 'qq');
      const preset = PRESETS[presetKey] || PRESETS.qq;
      return {
        preset: presetKey,
        account: cred?.account || '',
        accountMasked: cred ? maskEmail(cred.account) : '',
        hasToken: Boolean(cred?.token),
        imapHost: pick('imapHost', preset.imapHost),
        imapPort: Number(pick('imapPort', preset.imapPort)),
        imapSecure: pick('imapSecure', true) !== false,
        smtpHost: pick('smtpHost', preset.smtpHost),
        smtpPort: Number(pick('smtpPort', preset.smtpPort)),
        smtpSecure: pick('smtpSecure', true) !== false,
        dataDir,
        // 存储后端：qqmail（QQ 邮箱 IMAP）或 baidupan（百度网盘官方 API）
        storageKind: pick('storageKind', 'qqmail'),
        // 百度后端专用
        baiduAppName: pick('baiduAppName', ''),
        // 百度凭据是否就绪（不返回 token 本身）
        baidu: {
          appName: pick('baiduAppName', ''),
          hasCredentials: Boolean(cred?.baidu?.accessToken),
          hasRefreshToken: Boolean(cred?.baidu?.refreshToken),
          hasAppKey: Boolean(cred?.baidu?.appKey && cred?.baidu?.appSecret),
          expiresAt: cred?.baidu?.expiresAt || 0,
          vipType: cred?.baidu?.vipType ?? null,
        },
        // 远端文件夹前缀：空 = 生产（sync-shuttle / -config / -lock）；
        // 设了前缀则所有文件夹加前缀，用于让测试与生产数据彻底隔离。
        // 生产环境不要设它。
        folderPrefix: pick('folderPrefix', ''),
        // volumeBytes 仅作兜底：正常路径下分卷大小取自 adapter（qqmail 固定 40 MiB）。
        // 保留它是为了让「adapter 构造失败」时上传流程仍能算出合理分卷，
        // 不因为一个配置读不到就整条流程崩掉。
        volumeMiB: Math.max(1, Math.round(Number(pick('volumeBytes', DEFAULTS.volumeBytes)) / (1024 * 1024))),
        volumeBytes: Number(pick('volumeBytes', DEFAULTS.volumeBytes)),
        archiveBackend: 'zip.js',
        keepPrevDefault: pick('keepPrevDefault', false) === true,
        volumeGapMs: Number(pick('volumeGapMs', DEFAULTS.volumeGapMs)),
        /**
         * ZIP 压缩级别 0–9，默认 1（见 paths.js DEFAULTS.archiveLevel 的实测依据）。
         * 这里做一次 clamp：配置里写错（负数、10、NaN、字符串）都不会抛错，
         * 而是收敛到合法区间，避免一个笔误让整次同步失败。
         */
        archiveLevel: clampLevel(pick('archiveLevel', DEFAULTS.archiveLevel)),
        capacityBytes: Number(pick('capacityBytes', DEFAULTS.capacityBytes)),
        lockTtlMs: Number(pick('lockTtlMs', DEFAULTS.lockTtlMs)),
        lockHeartbeatMs: Number(pick('lockHeartbeatMs', DEFAULTS.lockHeartbeatMs)),
        logLevel: pick('logLevel', 'info'),
        readOnly: pick('readOnly', false) === true,
      };
    },

    /** 只有宿主内部用的连接参数（含 token）。 */
    connection() {
      const cred = refreshCred();
      const s = this.snapshot();
      return {
        account: cred?.account || '',
        token: cred?.token || '',
        imapHost: s.imapHost,
        imapPort: s.imapPort,
        imapSecure: s.imapSecure,
        smtpHost: s.smtpHost,
        smtpPort: s.smtpPort,
        smtpSecure: s.smtpSecure,
      };
    },

    hasCredentials() {
      const cred = refreshCred();
      // 百度后端：只要拿到过 OAuth token 就算已配置
      if (pick('storageKind', 'qqmail') === 'baidupan') {
        return Boolean(cred?.baidu?.accessToken);
      }
      return Boolean(cred?.account && cred?.token);
    },

    // ── 配置来源标注（界面 tooltip 用）──────────────────────────────
    //
    // 为什么需要：界面「运行参数」卡片上的值，来源并不统一——
    //   override：用户在本页切过，立即生效、存 runtime-override.json
    //   patch   ：profile 的 cordis.patch.yml 或 bundle 默认层，改后要重启
    //   default ：代码里的 DEFAULTS / PRESETS 兜底，用户从未配置过
    // 不标出来，用户会以为每项都能在本页改，或者以为改了重启就生效。
    //
    // ⚠️ 只描述「这个值打哪儿来」，不参与取值——取值仍是 pick()。
    //    两边逻辑一旦分叉就会出现「tooltip 说 default、实际是 override」的错。

    /**
     * 每个可配置项当前来自哪一层。
     * @param {string[]} [names] 想查的键；省略则返回全部已知键
     * @returns {Record<string, 'override'|'patch'|'default'>}
     */
    sources(names) {
      const keys = Array.isArray(names) && names.length ? names : KNOWN_CONFIG_KEYS;
      const out = {};
      for (const k of keys) {
        const ov = overrideCache[k];
        if (ov !== undefined && ov !== null && ov !== '') {
          out[k] = 'override';
        } else if (patch[k] !== undefined && patch[k] !== null && patch[k] !== '') {
          out[k] = 'patch';
        } else {
          out[k] = 'default';
        }
      }
      return out;
    },

    /** patch 里实际给了哪些键（用于区分「bundle 默认层」与「用户改过」）。 */
    patchKeys() {
      return Object.keys(patch).filter(
        (k) => patch[k] !== undefined && patch[k] !== null && patch[k] !== '',
      );
    },

    // ── 运行期覆盖（界面切换后端用）────────────────────────────────

    /** 只读：当前覆盖项。 */
    runtimeOverride() {
      return { ...overrideCache };
    },

    /**
     * 设置运行期覆盖（局部合并）。
     * 传入空字符串 / null 表示**清除**该覆盖项，回落到 patch。
     */
    setRuntimeOverride(patchIn) {
      const next = { ...overrideCache };
      for (const [k, v] of Object.entries(patchIn || {})) {
        if (!OVERRIDABLE.has(k)) continue;
        if (v === undefined || v === null || v === '') delete next[k];
        else next[k] = v;
      }
      writeJsonAtomic(OVERRIDE_FILE, next);
      try {
        fs.chmodSync(OVERRIDE_FILE, 0o600);
      } catch {
        /* Windows 上一般无效，忽略 */
      }
      overrideCache = next;
      logger?.info('已更新运行期覆盖', { keys: Object.keys(next) });
      return { ...next };
    },

    /** 清空全部覆盖（回落到 cordis.patch.yml）。 */
    clearRuntimeOverride() {
      try {
        fs.unlinkSync(OVERRIDE_FILE);
      } catch {
        /* ignore */
      }
      overrideCache = {};
      logger?.warn('已清除运行期覆盖，回落到 profile 配置');
    },

    // ── 百度后端凭据（OAuth）────────────────────────────────────────
    //
    // 结构与邮箱不同：一个 credentials.json 里用 `baidu` 字段隔离，
    // 两个后端可以共存而不互相覆盖。

    /** 宿主内部用：完整的百度凭据（含 token）。 */
    baiduCredentials() {
      const cred = refreshCred();
      const b = cred?.baidu || {};
      return {
        appKey: pick('baiduAppKey', '') || b.appKey || '',
        appSecret: pick('baiduAppSecret', '') || b.appSecret || '',
        accessToken: b.accessToken || '',
        refreshToken: b.refreshToken || '',
        expiresAt: Number(b.expiresAt) || 0,
        lastRefreshAt: Number(b.lastRefreshAt) || 0,
        vipType: b.vipType ?? null,
      };
    },

    /**
     * 保存百度凭据（合并而非覆盖，避免丢字段）。
     * 只落本机 credentials.json（600），绝不进 cordis.patch.yml。
     */
    saveBaiduCredentials(patch) {
      const existing = readJsonSafe(paths.credentials) || {};
      const prev = existing.baidu && typeof existing.baidu === 'object' ? existing.baidu : {};
      const next = { ...prev };
      for (const [k, v] of Object.entries(patch || {})) {
        if (v === undefined || v === null || v === '') continue;
        next[k] = v;
      }
      writeJsonAtomic(paths.credentials, { ...existing, baidu: next });
      try {
        fs.chmodSync(paths.credentials, 0o600);
      } catch {
        /* Windows 上一般无效，忽略 */
      }
      try {
        credMtime = fs.statSync(paths.credentials).mtimeMs;
      } catch {
        credMtime = Date.now();
      }
      credCache = readCredFile();
      // 只记「哪些字段被更新」，不记值
      logger?.info('已保存百度凭据', { fields: Object.keys(patch || {}).filter((k) => patch[k]) });
      return {
        hasAccessToken: Boolean(next.accessToken),
        expiresAt: Number(next.expiresAt) || 0,
      };
    },

    clearBaiduCredentials() {
      const existing = readJsonSafe(paths.credentials);
      if (!existing || typeof existing !== 'object') return;
      const rest = { ...existing };
      delete rest.baidu;
      if (Object.keys(rest).length) {
        writeJsonAtomic(paths.credentials, rest);
      } else {
        try {
          fs.unlinkSync(paths.credentials);
        } catch {
          /* ignore */
        }
      }
      credCache = readCredFile();
      logger?.warn('已清除百度凭据');
    },

    /** 保存账号与授权码（只落本机 credentials.json，权限 600）。 */
    saveCredentials({ account, token }) {
      const acc = String(account || '').trim();
      const tok = String(token || '').trim();
      if (!acc || !tok) throw new Error('账号与授权码都不能为空');
      if (!/^[^\s@]+@[^\s@]+$/.test(acc)) throw new Error('邮箱地址格式不正确');
      // ⚠️ 合并写入：不能覆盖掉同一文件里的 baidu 凭据
      const existing = readJsonSafe(paths.credentials) || {};
      writeJsonAtomic(paths.credentials, { ...existing, account: acc, token: tok });
      try {
        fs.chmodSync(paths.credentials, 0o600);
      } catch {
        /* Windows 上一般无效，忽略 */
      }
      credCache = readCredFile();
      try {
        credMtime = fs.statSync(paths.credentials).mtimeMs;
      } catch {
        credMtime = Date.now();
      }
      logger?.info('已保存邮箱凭据', { account: maskEmail(acc) });
      return { account: acc, accountMasked: maskEmail(acc) };
    },

    clearCredentials() {
      // 只清邮箱凭据，保留 baidu 部分
      const existing = readJsonSafe(paths.credentials);
      if (existing && typeof existing === 'object' && existing.baidu) {
        const rest = { ...existing };
        delete rest.account;
        delete rest.token;
        writeJsonAtomic(paths.credentials, rest);
        credCache = readCredFile();
        return;
      }
      try {
        fs.unlinkSync(paths.credentials);
      } catch {
        /* ignore */
      }
      credCache = null;
      credMtime = 0;
      logger?.warn('已清除邮箱凭据');
    },
  };
}
