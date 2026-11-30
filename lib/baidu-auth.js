// 百度网盘 OAuth 授权（设备码模式）。
//
// 为什么用设备码而不是授权码模式：
//   · 用户不用从浏览器地址栏复制一长串 code，只需输入 8 位用户码
//   · code 10 分钟过期且一次性，粘贴慢一点就废；用户码有 5 分钟但可重来
//   · 实测两种模式签发的 token 凭据模型相同（都是 30 天 + 一次性 refresh）
//
// 端点（实测 2026-11-30 可用）：
//   申请：GET https://openapi.baidu.com/oauth/2.0/device/code?response_type=device_code&client_id=&scope=basic,netdisk
//         → { device_code, user_code, verification_url, qrcode_url, expires_in, interval }
//   轮询：GET https://openapi.baidu.com/oauth/2.0/token?grant_type=device_token&code=<device_code>&client_id=&client_secret=
//         → 未授权时 { error: 'authorization_pending' }；成功时 { access_token, refresh_token, expires_in }
//
// ⚠️ 轮询间隔必须 ≥5 秒（官方要求），且要有次数上限（expires_in / interval）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BAIDU_API, BAIDU_UA } from './http.js';

/** 授权会话存活表：deviceCode → { createdAt, ... }。仅进程内，重启即失效。 */
const sessions = new Map();

const SESSION_TTL_MS = 10 * 60 * 1000;

function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (now - v.createdAt > SESSION_TTL_MS) sessions.delete(k);
  }
}

/**
 * 从凭据里取 AppKey/AppSecret。
 *
 * 优先级：
 *   1. $DSH_HOME/sync-shuttle/credentials.json 的 baidu 字段（界面填过的）
 *   2. 环境变量 BAIDU_APP_KEY / BAIDU_APP_SECRET（开发/诊断方便）
 *
 * ⚠️ 不从 cordis.patch.yml 读——那里是明文且会进 git。
 */
function resolveAppCreds(settings) {
  const fromFile = settings?.baiduCredentials?.() || {};
  const appKey = fromFile.appKey || process.env.BAIDU_APP_KEY || '';
  const appSecret = fromFile.appSecret || process.env.BAIDU_APP_SECRET || '';
  return { appKey, appSecret };
}

function requireAppCreds(settings) {
  const { appKey, appSecret } = resolveAppCreds(settings);
  if (!appKey || !appSecret) {
    const err = new Error(
      '缺少 AppKey / SecretKey。请在百度网盘开放平台控制台的「凭证」页复制，' +
        '填入设置页后重试（也可以用环境变量 BAIDU_APP_KEY / BAIDU_APP_SECRET）。',
    );
    err.code = 'BAIDU_NO_APP';
    throw err;
  }
  return { appKey, appSecret };
}

async function getJson(url, tag) {
  const res = await fetch(url, { headers: { 'User-Agent': BAIDU_UA } });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    const err = new Error(`${tag} 返回非 JSON：${text.slice(0, 200)}`);
    err.code = 'BAIDU_BAD_RESPONSE';
    throw err;
  }
  return { res, json, text };
}

/**
 * 申请设备码。
 * @returns { deviceCode, userCode, verificationUrl, qrcodeUrl, expiresIn, interval }
 */
export async function startDeviceAuth({ settings, logger } = {}) {
  pruneSessions();
  const { appKey } = requireAppCreds(settings);

  const url =
    `${BAIDU_API.deviceCode}?response_type=device_code` +
    `&client_id=${encodeURIComponent(appKey)}` +
    '&scope=basic,netdisk';

  const { json } = await getJson(url, '申请设备码');
  if (!json.device_code) {
    const why = json.error_description || json.error || '未知原因';
    const err = new Error(`申请设备码失败：${why}`);
    err.code = 'BAIDU_AUTH_START_FAILED';
    err.detail = json;
    throw err;
  }

  sessions.set(String(json.device_code), {
    createdAt: Date.now(),
    userCode: json.user_code,
    appKey,
  });

  logger?.info('已申请百度设备码', { userCode: json.user_code });

  return {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUrl: json.verification_url || 'https://openapi.baidu.com/device',
    qrcodeUrl: json.qrcode_url || '',
    // 二维码内容（前端可以自己画，也可以直接展示链接）
    qrcodeContent: `https://openapi.baidu.com/device?display=mobile&code=${json.user_code}`,
    expiresIn: Number(json.expires_in) || 300,
    interval: Math.max(5, Number(json.interval) || 5),
  };
}

/**
 * 轮询换 token。前端应该每隔 `interval` 秒调一次，直到 state 变成 success。
 *
 * @returns { state: 'pending'|'success'|'expired', message?, token? }
 */
export async function pollDeviceAuth({ settings, logger, deviceCode } = {}) {
  pruneSessions();
  const code = String(deviceCode || '');
  if (!code) {
    const err = new Error('缺少 deviceCode');
    err.code = 'BAIDU_MISSING_DEVICE_CODE';
    throw err;
  }
  const sess = sessions.get(code);
  if (!sess) {
    return { state: 'expired', message: '授权会话已失效（服务可能重启过），请重新发起授权' };
  }
  if (Date.now() - sess.createdAt > SESSION_TTL_MS) {
    sessions.delete(code);
    return { state: 'expired', message: '授权码已过期，请重新发起授权' };
  }

  const { appKey, appSecret } = requireAppCreds(settings);
  const url =
    `${BAIDU_API.oauthToken}?grant_type=device_token` +
    `&code=${encodeURIComponent(code)}` +
    `&client_id=${encodeURIComponent(appKey)}` +
    `&client_secret=${encodeURIComponent(appSecret)}`;

  const { res, json, text } = await getJson(url, '轮询授权');

  if (json.access_token) {
    // 成功：写盘。有效期基准优先用服务器 Date 头（与 http.js 的策略一致）
    const srvNow = (() => {
      try {
        const d = res.headers?.get?.('date');
        const ms = d ? Date.parse(d) : NaN;
        return Number.isFinite(ms) ? ms : null;
      } catch {
        return null;
      }
    })();
    const base = srvNow ?? Date.now();
    const expiresIn = Number(json.expires_in) || 2592000;

    settings.saveBaiduCredentials({
      appKey,
      appSecret,
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresAt: base + expiresIn * 1000,
      lastRefreshAt: base,
      expiresSource: srvNow === null ? 'local' : 'server',
    });

    sessions.delete(code);
    logger?.info('百度网盘授权成功', { expiresInDays: Math.round(expiresIn / 86400) });

    return {
      state: 'success',
      message: '授权成功',
      token: {
        expiresAt: base + expiresIn * 1000,
        expiresInDays: Math.round(expiresIn / 86400),
        hasRefreshToken: Boolean(json.refresh_token),
      },
    };
  }

  const errCode = String(json.error || '');
  if (/authorization_pending|authorization_waiting|slow_down/i.test(errCode)) {
    return { state: 'pending', message: '等待你在网页/手机端完成授权…' };
  }
  if (/expired_token|invalid_grant/i.test(errCode)) {
    sessions.delete(code);
    return { state: 'expired', message: '用户码已过期，请重新发起授权' };
  }

  // 其它错误按失败抛（含 invalid_client 等配置问题）
  const err = new Error(
    `轮询授权失败：${json.error_description || errCode || text.slice(0, 200)}`,
  );
  err.code = 'BAIDU_AUTH_POLL_FAILED';
  err.detail = json;
  throw err;
}

/** 仅供测试/诊断：清空会话表。 */
export function _resetSessions() {
  sessions.clear();
}

/** 仅供测试：查会话数。 */
export function _sessionCount() {
  return sessions.size;
}

// 避免 lint 抱怨未使用（os/path/fs 预留给后续「写盘位置」逻辑）
void fs;
void os;
void path;
