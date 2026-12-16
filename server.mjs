#!/usr/bin/env node
/**
 * BiliNest —— 本地代理服务器
 * ------------------------------------------------------------------
 * 职责：
 *   1. 托管 public/ 目录下的前端静态页面（零第三方依赖，Node.js 18+ 即可运行）；
 *   2. 将前端发来的 B 站只读 API 请求转发到官方接口，规避浏览器跨域（CORS）限制；
 *   3. （可选）维护 B 站开放平台 OAuth 会话，需自行配置应用凭证。
 *
 * 安全设计：
 *   - 仅允许转发白名单内的少量只读接口，防止本机服务被当作任意 URL 的开放代理；
 *   - 不硬编码任何敏感信息：Cookie / OAuth 凭证全部来自请求头或环境变量；
 *   - 服务器不在磁盘上保存任何凭据；OAuth 会话仅存内存，服务重启即失效；
 *   - 内置基础频率限制，避免对 B 站接口造成压力。
 *
 * 用法：
 *   npm start                 # 等价于 node server.mjs
 *   浏览器打开 http://127.0.0.1:4173
 * ------------------------------------------------------------------
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import net from 'node:net';
import tls from 'node:tls';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOG_FILE = path.join(__dirname, 'bilinest.log');
const PORT_FILE = path.join(__dirname, 'bilinest.port');

/* ------------------------------------------------------------------
 * 0.1 本机数据目录（服务端自己落盘的东西放这里）
 *     故意放在用户配置目录而不是安装目录：
 *       - 安装到 Program Files 时普通用户没有写权限；
 *       - 卸载 / 覆盖安装时不会被一起清掉。
 *     Windows: %APPDATA%\BiliNest\
 *     其他平台: ~/.config/BiliNest/
 * ------------------------------------------------------------------ */
const DATA_DIR = process.env.BILINEST_DATA_DIR
  || (process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'BiliNest')
    : path.join(os.homedir(), '.config', 'BiliNest'));
// 客户端状态（localStorage）的备份：换浏览器 / 清过浏览器数据时用来恢复
const STATE_BACKUP_FILE = path.join(DATA_DIR, 'state-backup.json');
const STATE_BACKUP_LIMIT = 8 * 1024 * 1024;   // 8MB，够装很长的观看记录

// 应用版本：从 package.json 读，避免版本号两处手写。
// /api/health 会带上它，设置 →「关于」据此显示，发布时也能一眼核对。
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
})();

/* ------------------------------------------------------------------
 * 0.2 版本更新检查
 *     设置 →「关于」里的"检查更新"用。走 GitHub 官方 release 接口：
 *       - 由本地服务去请求，前端不用碰跨域，也不需要 token（公开仓库）；
 *       - 结果缓存 10 分钟，避免频繁刷新把匿名配额（60 次/小时）用完。
 *     另外判断这份代码是不是 git 检出：是的话，界面上除了"下载安装包"，
 *     还能直接"拉取更新"（git pull --ff-only），省掉手动开终端。
 * ------------------------------------------------------------------ */
const UPDATE_REPO = 'JLWLIMOU/BiliNest';
const UPDATE_RELEASE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const UPDATE_CACHE_MS = 10 * 60 * 1000;
const IS_GIT_CHECKOUT = fs.existsSync(path.join(__dirname, '.git'));
// 发布包里用于"就地自更新"的那一份（便携版 zip）
const UPDATE_ZIP_ASSET_RE = /-portable\.zip$/i;
let updateCache = { at: 0, data: null };

/* ------------------------------------------------------------------
 * 0.2 出站请求：走代理还是直连
 *
 * 为什么需要这一节：Node 自带的 fetch **不读系统代理**。而用户的"梯子"通常是
 * 系统代理模式 —— 浏览器走它、Node 直连，于是浏览器能打开 GitHub 页面，
 * 应用内下载却超时或被重置（表现就是"开了梯子也不行"）。
 *
 * 所以这里自己实现一个够用的 https GET：可选 CONNECT 隧道穿代理、自动发现代理
 * （环境变量 → Windows 系统代理）、失败时换通道重试，并把每条通道的失败原因
 * 一起报出来。只给"更新相关"的请求用 —— B 站接口是国内的，不该被塞进代理。
 * ------------------------------------------------------------------ */

/** 解析 "http://127.0.0.1:7890" / "127.0.0.1:7890" → { host, port }；socks 不支持（返回 null 走直连） */
function parseProxySpec(raw) {
  const s = String(raw || '').trim();
  if (!s || /^socks/i.test(s)) return null;
  const m = /^(?:https?:\/\/)?([^\/:]+):(\d+)\s*$/i.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  return port ? { host: m[1], port } : null;
}

let proxyCache = { at: 0, spec: null };

/** 环境变量里的代理（大小学都认，很多工具两种都写） */
function envProxySpec() {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy ||
              process.env.HTTP_PROXY || process.env.http_proxy ||
              process.env.ALL_PROXY || process.env.all_proxy || '';
  return parseProxySpec(raw);
}

/**
 * Windows 系统代理：读注册表里浏览器用的那套设置（只读）。
 * ProxyServer 可能是 "127.0.0.1:7890"，也可能是 "http=...;https=..." 的分号写法。
 * 结果缓存 60 秒，免得每次检查更新都去读一遍注册表。
 */
function systemProxySpec() {
  if (Date.now() - proxyCache.at < 60000) return proxyCache.spec;
  proxyCache = { at: Date.now(), spec: null };
  if (process.platform !== 'win32') return null;
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const out = execFileSync('reg.exe', ['query', key], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
    const val = (name) => {
      const line = out.split(/\r?\n/).find((l) => new RegExp('\\b' + name + '\\s+REG_', 'i').test(l)) || '';
      return line.replace(/^.*\bREG_(?:SZ|DWORD|EXPAND_SZ)\s+/i, '').trim();
    };
    if (val('ProxyEnable') !== '0x1') return null;
    const server = val('ProxyServer');
    let spec = parseProxySpec(server);
    if (!spec && server) {
      const parts = server.split(';');
      const pick = (n) => {
        const hit = parts.find((p) => p.trim().toLowerCase().startsWith(n + '='));
        return hit ? hit.split('=')[1] : '';
      };
      spec = parseProxySpec(pick('https')) || parseProxySpec(pick('http')) || null;
    }
    proxyCache.spec = spec;
  } catch { /* 读不到就按"没有代理"处理 */ }
  return proxyCache.spec;
}

/** 候选通道：配了代理先用代理，最后一定留一条直连兜底 */
function outboundChannels() {
  const list = [];
  const env = envProxySpec();
  if (env) list.push({ label: '环境变量代理 ' + env.host + ':' + env.port, proxy: env });
  const sys = systemProxySpec();
  if (sys && (!env || sys.host !== env.host || sys.port !== env.port)) {
    list.push({ label: '系统代理 ' + sys.host + ':' + sys.port, proxy: sys });
  }
  list.push({ label: '直连', proxy: null });
  return list;
}

/** 通过 HTTP 代理开一条 CONNECT 隧道，再在上面握手 TLS，返回可直接用的 TLS socket */
function connectViaProxy(proxy, host, port, cb) {
  const sock = net.connect({ host: proxy.host, port: proxy.port });
  let done = false;
  let head = Buffer.alloc(0);
  const fail = (err) => {
    if (done) return;
    done = true;
    try { sock.destroy(); } catch { /* ignore */ }
    cb(err instanceof Error ? err : new Error(String(err)));
  };
  sock.setTimeout(15000, () => fail(new Error('代理连接超时')));
  sock.once('error', (e) => fail(new Error('代理不可用（' + (e.code || e.message) + '）')));
  sock.once('connect', () => {
    sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\n' +
               'Host: ' + host + ':' + port + '\r\n\r\n');
  });
  const onData = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const idx = head.indexOf('\r\n\r\n');
    if (idx < 0) {
      if (head.length > 8192) fail(new Error('代理返回数据异常'));
      return;
    }
    sock.removeListener('data', onData);
    sock.setTimeout(0);
    const firstLine = head.slice(0, head.indexOf('\r\n')).toString('latin1');
    const code = Number((/^HTTP\/1\.[01]\s+(\d{3})/.exec(firstLine) || [])[1] || 0);
    if (code !== 200) return fail(new Error('代理拒绝 CONNECT（' + firstLine.trim() + '）'));
    const rest = head.slice(idx + 4);
    if (rest.length) sock.unshift(rest);   // CONNECT 之后残留在缓冲里的字节交还给 TLS
    let tlsSock;
    try {
      tlsSock = tls.connect({ socket: sock, servername: host });
    } catch (e) {
      return fail(e);
    }
    tlsSock.once('error', fail);
    tlsSock.once('secureConnect', () => {
      if (done) return;
      done = true;
      tlsSock.removeListener('error', fail);
      cb(null, tlsSock);
    });
  };
  sock.on('data', onData);
}

/** 单次 https GET（不跟随跳转）；proxy 非空时走 CONNECT 隧道 */
function httpsGetOnce(urlStr, opts) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return reject(new Error('地址无效：' + urlStr));
    }
    if (u.protocol !== 'https:') return reject(new Error('只支持 https：' + urlStr));
    const port = Number(u.port || 443);
    const timeoutMs = opts.timeoutMs || 30000;
    const req = https.request({
      method: 'GET',
      host: u.hostname,
      port,
      path: u.pathname + u.search,
      headers: opts.headers || {},
      timeout: timeoutMs,
      /*
       * 注意：这里**不能**写 agent: false —— 实测那样会让 createConnection 被忽略、
       * 请求静默直连（代理等于没生效，且完全看不出来）。不传 agent 时才走我们的隧道。
       */
      createConnection: opts.proxy
        ? (o, cb) => connectViaProxy(opts.proxy, u.hostname, port, cb)
        : undefined
    }, (res) => resolve({ status: res.statusCode, headers: res.headers, stream: res }));
    req.on('timeout', () => req.destroy(new Error('连接超时（' + Math.round(timeoutMs / 1000) + ' 秒无响应）')));
    req.on('error', reject);
    req.end();
  });
}

/** 带"换通道 + 跟随跳转"的 GET（release 资产会 302 到 objects.githubusercontent.com） */
async function httpGet(urlStr, opts = {}) {
  const channels = outboundChannels();
  let current = urlStr;
  for (let hop = 0; hop <= 5; hop++) {
    const errors = [];
    let res = null;
    for (const ch of channels) {
      try {
        res = await httpsGetOnce(current, Object.assign({}, opts, { proxy: ch.proxy }));
        if (ch.proxy) log('[http] 经' + ch.label + ' 访问 ' + new URL(current).host);
        break;
      } catch (e) {
        errors.push(ch.label + ' ' + (e.message || e));
      }
    }
    if (!res) throw new Error(errors.join('；'));
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      res.stream.resume();                       // 跳转响应体丢掉即可
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error('跳转次数过多');
}

/** 把响应体读成字符串（带上限，避免被塞大文件） */
function readAll(stream, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    stream.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        stream.destroy();
        reject(new Error('响应体积异常'));
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

/** 比较 x.y.z；a > b 返回 1，相等 0，小于 -1（缺位按 0 处理） */
function compareVersion(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/**
 * 从 release 正文里挑出"重要提醒"。
 *
 * 约定：紧急提醒写在正文最上面（第一个 `##` 小标题之前），以 ⚠ 开头。
 * 为什么用正文而不是加个新字段：旧版本的更新检查只认 GitHub 的 `body`
 * （原样显示在"这次更新了什么"里），写在正文顶部它们照样能看到；
 * 新版本再用这个函数把它提出来，直接摆到设置面板和更新确认框里。
 */
function extractUrgent(body) {
  const text = String(body || '');
  const cut = text.search(/^##\s/m);
  const head = (cut >= 0 ? text.slice(0, cut) : text).trim();
  /* 正文最上面那一两句结论是给 GitHub 页面看的，紧急提醒从 ⚠ 开始取 */
  const at = head.indexOf('⚠');
  return at >= 0 ? head.slice(at).trim() : '';
}

/**
 * 应用内「这次更新了什么」是纯文本（直接 textContent），所以要把只给 GitHub 页面
 * 看的排版去掉：下载 / 升级两节整段不要，<details> 折叠块整块不要（根因、逐条提交
 * 这些深究内容），markdown 标记也去掉。⚠ 那段已经单独提出来摆在提示框里，这里去掉
 * 免得重复。
 */
function notesForApp(body) {
  let text = String(body || '');
  const stop = text.search(/^##[^\n]*(下载|升级)/m);
  if (stop >= 0) text = text.slice(0, stop);
  text = text.replace(/<details[\s\S]*?<\/details>/gi, '');
  return text
    .split('\n')
    .filter((line) => !/^\s*>?\s*⚠/.test(line))
    .join('\n')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function checkUpdate(force) {
  if (!force && updateCache.data && Date.now() - updateCache.at < UPDATE_CACHE_MS) {
    return updateCache.data;
  }
  const res = await httpGet(UPDATE_RELEASE_API, {
    headers: { 'User-Agent': 'BiliNest/' + APP_VERSION, Accept: 'application/vnd.github+json' },
    timeoutMs: 25000
  });
  if (res.status !== 200) {
    /*
     * 把 GitHub 自己给的原因带上：最常见的 403 是"匿名接口每小时 60 次"用完了
     * （校园网 / 公司网 / 运营商 NAT 出口是共享 IP，很容易撞上），
     * 不解释的话用户会以为是自己的网络或应用坏了。
     */
    let why = '';
    try {
      const body = await readAll(res.stream, 64 * 1024);
      const msg = (JSON.parse(body) || {}).message || '';
      if (msg) why = '（' + String(msg).slice(0, 120) + '）';
    } catch { /* 读不出原因就算了 */ }
    throw new Error('GitHub 返回 ' + res.status + why);
  }
  const rel = JSON.parse(await readAll(res.stream, 4 * 1024 * 1024));
  const latest = String(rel.tag_name || '').replace(/^v/i, '');
  const assets = (rel.assets || []).map((a) => ({
    name: a.name,
    size: a.size,
    url: a.browser_download_url
  }));
  const data = {
    ok: true,
    current: APP_VERSION,
    latest,
    hasUpdate: compareVersion(latest, APP_VERSION) > 0,
    publishedAt: rel.published_at || rel.created_at || '',
    notes: notesForApp(rel.body),
    urgent: extractUrgent(rel.body),
    htmlUrl: rel.html_url || `https://github.com/${UPDATE_REPO}/releases`,
    assets,
    hasPortable: assets.some((a) => UPDATE_ZIP_ASSET_RE.test(a.name)),
    canGitPull: IS_GIT_CHECKOUT
  };
  updateCache = { at: Date.now(), data };
  return data;
}

/** 拉取源码更新（只对 git 检出有意义）：--ff-only，本地有改动就直接失败，不动你的工作区 */
function gitPull() {
  return new Promise((resolve) => {
    if (!IS_GIT_CHECKOUT) {
      resolve({ ok: false, message: '这份代码不是 git 检出，请用安装包更新' });
      return;
    }
    execFile('git', ['pull', '--ff-only'], { cwd: __dirname, timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join('\n').trim();
      if (err) {
        resolve({ ok: false, message: (err.message || 'git pull 失败') + (output ? '\n' + output : ''), output });
        return;
      }
      updateCache = { at: 0, data: null };   // 更新完让下次检查重新拉
      resolve({ ok: true, output, changed: !/Already up[ -]to[ -]date/i.test(output) });
    });
  });
}

/* ------------------------------------------------------------------
 * 0.3 就地自更新（安装版 / 便携版）
 *     以前点"更新"只是 window.open 到 GitHub 的下载地址：用户被丢进浏览器，
 *     还得自己找文件、跑安装程序 —— 观感上就是"跳去了 GitHub 网站"。
 *     现在服务端自己把发布包（*-portable.zip）下下来、就地替换 server.mjs 与
 *     public/，然后重启自己，前端只管等它回来刷新页面。
 *
 *     只覆写白名单里的程序文件：用户数据在 %APPDATA%\BiliNest\，.env 也不在
 *     名单内，不会被碰到。
 * ------------------------------------------------------------------ */
const UPDATE_ZIP_LIMIT = 40 * 1024 * 1024;   // 发布包约 1MB，给足余量
const UPDATE_FILES = new Set([
  'server.mjs', 'package.json', 'launcher.vbs', 'create-shortcut.ps1',
  'start.sh', 'bin/bilinest.mjs', 'README.md', 'CHANGELOG.md', 'LICENSE', '.env.example'
]);

/** 发布包里允许被覆写的路径；public/ 整个目录都在内（前端全在这里） */
function isUpdatablePath(rel) {
  return UPDATE_FILES.has(rel) || rel.startsWith('public/');
}

/** 归一化 zip 内条目名；越界（绝对路径 / ..）一律拒绝 */
function safeRelPath(name) {
  const clean = String(name || '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return '';
  const parts = clean.split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) return '';
  return parts.join('/');
}

/** 发布包通常套一层顶层目录（BiliNest-1.4.3/...）；全部同层时返回要裁掉的长度 */
function topDirCut(names) {
  if (names.length < 2) return 0;
  const first = names[0].split('/')[0];
  const sameTop = names.every((n) => n.includes('/') && n.split('/')[0] === first);
  return sameTop ? first.length + 1 : 0;
}

/**
 * 极简 ZIP 解析：只认 store(0) / deflate(8) —— 自己的发布包就这两种，
 * 换来的是"零第三方依赖"，和项目其余部分一致。
 */
function readZip(buf) {
  let eocd = -1;
  const from = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP 目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;                 // 目录条目：写文件时按需创建
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error('ZIP 数据头损坏：' + name);
    }
    const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩方式（' + method + '）：' + name);
    if (uncompSize && data.length !== uncompSize) throw new Error('解压大小不符：' + name);
    out.push({ name, data });
  }
  return out;
}

/** 下载到磁盘（带体积上限，避免被塞大文件） */
async function downloadTo(url, dest, limit) {
  const res = await httpGet(url, {
    headers: { 'User-Agent': 'BiliNest/' + APP_VERSION, Accept: 'application/octet-stream' },
    timeoutMs: 60000
  });
  if (res.status !== 200) {
    res.stream.resume();
    throw new Error('下载失败：HTTP ' + res.status);
  }
  const len = Number(res.headers['content-length'] || 0);
  if (len && len > limit) {
    res.stream.destroy();
    throw new Error('发布包体积异常，已中止');
  }
  let seen = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > limit) return cb(new Error('发布包体积异常，已中止'));
      cb(null, chunk);
    }
  });
  /*
   * 两道保险：
   *   · 连接层：httpGet 的 socket 空闲超时（60 秒没数据就断）；
   *   · 总时长：下载超过 5 分钟直接放弃 —— 代理抽风时最怕"看着像在下载，其实永远下不完"。
   * 中断时给一句人话，别把 `aborted` / `premature close` 这种原始错误直接甩给用户。
   */
  const hardStop = setTimeout(() => {
    try { res.stream.destroy(new Error('下载超时（超过 5 分钟）')); } catch { /* ignore */ }
  }, 5 * 60 * 1000);
  try {
    await pipeline(res.stream, counter, fs.createWriteStream(dest));
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/aborted|premature close|ECONNRESET|socket hang up|超时/.test(msg)) {
      throw new Error('下载中断（网络或代理不稳定）：' + msg);
    }
    throw e;
  } finally {
    clearTimeout(hardStop);
  }
}

/** 写文件：先写临时文件再改名，避免替换到一半被读到（Windows 上 rename 会覆盖目标） */
function writeFileAtomic(dest, data) {
  const tmp = dest + '.bilinest-new';
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.writeFileSync(dest, data);                    // 目标被占用时退化为直接写
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** 下载最新发布包并就地替换程序文件；调用方负责重启服务 */
/**
 * 发布包的候选来源，按顺序试：
 *   1. release 里的便携包（下载会跳到 GitHub 的资产 CDN）；
 *   2. **GitHub 源码压缩包**（codeload.github.com，另一个域名）——
 *      这是"能打开 github.com、却下不动资产 CDN"的常见网络环境下唯一的自救办法：
 *      同样是 GitHub 自己发的包，不引入任何第三方镜像，内容就是这个 tag 的仓库文件，
 *      对更新来说完全够用（我们要的白名单文件它都有）。
 */
function updateSources(rel) {
  const list = [];
  const asset = (rel.assets || []).find((a) => UPDATE_ZIP_ASSET_RE.test(a.name));
  if (asset) list.push({ label: '发布包 ' + asset.name, url: asset.url });
  list.push({
    label: '源码包 v' + rel.latest,
    url: `https://codeload.github.com/${UPDATE_REPO}/zip/refs/tags/v${rel.latest}`
  });
  return list;
}

async function selfUpdateFromRelease() {
  const rel = await checkUpdate(true);               // 强制刷新，不用 10 分钟前的缓存
  if (!rel.hasUpdate) return { ok: false, message: '已经是最新版本 v' + rel.current + '，不需要更新。' };
  const sources = updateSources(rel);
  if (!sources.length) return { ok: false, message: '这次发布没有可下载的包，请到 Releases 页面手动更新。' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bilinest-update-'));
  try {
    /* 依次尝试每个来源：只要有一个能下下来并解析成功就用它 */
    let entries = null;
    const failures = [];
    for (const src of sources) {
      const zipPath = path.join(tmpDir, 'release.zip');
      try { fs.rmSync(zipPath, { force: true }); } catch { /* ignore */ }
      try {
        await downloadTo(src.url, zipPath, UPDATE_ZIP_LIMIT);
        entries = readZip(fs.readFileSync(zipPath));
        if (src.label.indexOf('源码包') === 0) log('[update] 资产 CDN 不可用，改用 ' + src.label);
        break;
      } catch (e) {
        failures.push(src.label + '：' + ((e && e.message) || e));
        log('[update] ' + src.label + ' 下载失败：' + ((e && e.message) || e));
      }
    }
    if (!entries) throw new Error(failures.join('；'));

    const names = entries.map((e) => safeRelPath(e.name)).filter(Boolean);
    const cut = topDirCut(names);
    const written = [];
    for (const e of entries) {
      const rel = safeRelPath(e.name);
      const target = rel ? rel.slice(cut) : '';
      if (!target || !isUpdatablePath(target)) continue;
      const dest = path.join(__dirname, target);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      writeFileAtomic(dest, e.data);
      written.push(target);
    }
    if (!written.length) return { ok: false, message: '发布包里没有可更新的文件。' };
    log(`[update] 就地更新 ${written.length} 个文件：v${rel.current} → v${rel.latest}`);
    return { ok: true, mode: 'zip', current: rel.current, latest: rel.latest, files: written.length };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败无所谓 */ }
  }
}

/**
 * 重启自己：开一个 detached 的辅助进程，等当前进程退出后（端口释放）再拉起新的一份。
 * 不能直接 spawn 新进程——旧进程还占着端口，server 的"端口被占用就顺延"逻辑会让新进程
 * 跑到别的端口上去（用户书签 / 端口文件就全乱了）。所以先等 pid 消失。
 */
function restartServerSoon() {
  const serverPath = path.join(__dirname, 'server.mjs');
  /*
   * 辅助脚本必须是 ESM：本仓库 package.json 里 type=module，
   * `node -e` 会按 ESM 解析这段代码 —— 用 require() 会直接抛错、进程秒退，
   * 症状就是"响应成功、但服务根本没重启"（页面刷新了，版本还是旧的）。
   */
  const script =
    'import { spawn } from "node:child_process";' +
    `const pid = ${process.pid};` +
    'const boot = () => {' +
    `  spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(serverPath)}], {` +
    `    cwd: ${JSON.stringify(__dirname)}, detached: true, stdio: "ignore", env: process.env, windowsHide: true` +
    '  }).unref();' +
    '};' +
    'const wait = () => {' +
    '  let alive = true;' +
    '  try { process.kill(pid, 0); } catch { alive = false; }' +
    '  if (alive) setTimeout(wait, 200); else setTimeout(boot, 300);' +
    '};' +
    'wait();';
  try {
    spawn(process.execPath, ['--input-type=module', '-e', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (e) {
    log(`[update] 起重启辅助进程失败：${e.message}`);
    return false;
  }
  // 留一点时间把响应写回去，再退出（退出后辅助进程会拉起新的）
  setTimeout(() => {
    // 端口文件不删：新进程接管后会写回同一个端口，删掉反而让启动脚本可能读不到
    process.exit(0);
  }, 400);
  return true;
}

/** 读取请求体（限长，避免被塞大文件） */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * 同源检查：备份文件里含 SESSDATA 等凭据，绝不能像普通只读接口那样
 * 允许任意站点跨域读取（那等于把 Cookie 送给用户访问的任意网页）。
 * 同源请求可能不带 Origin；跨域请求一定带，且不等于本机地址时拒绝。
 */
function isSameOriginRequest(req) {
  const host = String(req.headers.host || '');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  return origin === 'http://' + host || origin === 'https://' + host;
}

// ---------- 基础配置（全部来自环境变量，不硬编码任何敏感信息） ----------
const HOST = process.env.BILINEST_HOST || '127.0.0.1';
const PORT = Number(process.env.BILINEST_PORT || 4173);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BILI_REFERER = 'https://www.bilibili.com/';

/* ------------------------------------------------------------------
 * 日志：同时输出到控制台与 bilinest.log（便于排查扫码登录等问题）
 * ------------------------------------------------------------------ */
function log(...args) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${args.join(' ')}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
      fs.writeFileSync(LOG_FILE, '', 'utf8'); // 超过 2MB 截断，防止日志无限膨胀
    }
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {
    /* 日志写入失败不应影响服务 */
  }
}

/* ------------------------------------------------------------------
 * 端口文件：把实际监听的端口写成纯数字文本（bilinest.port），
 * 供 launcher.vbs / start.sh 打开正确地址（默认端口被占用时会顺延）。
 * ------------------------------------------------------------------ */
function writePortFile(port) {
  try {
    fs.writeFileSync(PORT_FILE, String(port), 'utf8');
  } catch (e) {
    log(`[port] 写入端口文件失败：${e.message}`);
  }
}

function removePortFile() {
  try {
    if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE);
  } catch (e) {
    /* 忽略删除失败 */
  }
}

/* ------------------------------------------------------------------
 * 1. API 白名单：path -> 上游 host
 *    只允许转发这些只读接口；其它路径一律 403。
 * ------------------------------------------------------------------ */
const API_ROUTES = new Map([
  ['/x/web-interface/nav', 'https://api.bilibili.com'],          // 登录信息 / WBI 密钥来源
  ['/x/web-interface/view', 'https://api.bilibili.com'],         // 视频详情（含分P与合集）
  ['/x/player/pagelist', 'https://api.bilibili.com'],            // 分P列表（备用）
  ['/x/v3/fav/folder/created/list', 'https://api.bilibili.com'], // 我创建的收藏夹（分页）
  ['/x/v3/fav/folder/created/list-all', 'https://api.bilibili.com'], // 我创建的收藏夹（全量）
  ['/x/v3/fav/resource/list', 'https://api.bilibili.com'],       // 收藏夹内容
  ['/x/v3/fav/resource/ids', 'https://api.bilibili.com'],        // 收藏夹内容 id（备用）
  ['/x/player/wbi/playurl', 'https://api.bilibili.com'],         // 播放地址（自研播放器）
  ['/x/player/v2', 'https://api.bilibili.com'],                  // 字幕/弹幕配置（旧接口，不稳定时勿用）
  ['/x/player/wbi/v2', 'https://api.bilibili.com'],              // 字幕/弹幕配置（WBI 签名版，官方现用）
  ['/x/v1/dm/list.so', 'https://api.bilibili.com'],              // 弹幕 XML（自研播放器）
  ['/x/v2/account/myinfo', 'https://app.bilibili.com'],          // 当前账号信息（Cookie 或 access_key）

  // --- UP主 功能 ---
  ['/x/web-interface/card', 'https://api.bilibili.com'],             // UP主卡片信息
  ['/x/polymer/web-space/seasons_series_list', 'https://api.bilibili.com'], // UP主的合集与列表
  ['/x/polymer/web-space/seasons_archives_list', 'https://api.bilibili.com'], // 合集内视频
  ['/x/series/archives', 'https://api.bilibili.com'],                // 列表中视频
]);

// 这些接口在被风控拦截（412）时，会尝试用 WBI 签名重试一次
const WBI_RETRY_PATHS = new Set(
  [...API_ROUTES.keys()].filter(
    (p) =>
      p === '/x/web-interface/view' ||
      p === '/x/player/pagelist' ||
      p === '/x/player/wbi/playurl' ||
      p === '/x/player/wbi/v2' ||
      p.startsWith('/x/v3/fav/')
  )
);

/* ------------------------------------------------------------------
 * 1.3 字幕 JSON 代理
 *     字幕文件位于 *.hdslb.com，部分浏览器会因 CORS 拦截；
 *     这里提供一个只允许 hdslb.com 域名的受控代理。
 * ------------------------------------------------------------------ */
const subtitleCache = new Map(); // url -> { body, expires }
const SUBTITLE_CACHE_TTL = 10 * 60 * 1000;

async function handleSubtitleProxy(res, url) {
  if (!rateLimitOk('subtitle')) {
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }
  const target = String(url.searchParams.get('url') || '');
  if (!/^https:\/\/([a-z0-9-]+\.)*hdslb\.com\//i.test(target)) {
    return sendJson(res, 403, { code: -403, message: '仅允许代理 hdslb.com 域名' });
  }
  // 字幕文件内容稳定不变，缓存 10 分钟，避免每次播放都回源拉取
  const cached = subtitleCache.get(target);
  if (cached && cached.expires > Date.now()) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    });
    return res.end(cached.body);
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300 * attempt));
    try {
      const r = await fetch(target, {
        headers: { 'User-Agent': UA, Referer: BILI_REFERER },
        signal: AbortSignal.timeout(15_000),
      });
      if (r.status >= 500 || r.status === 429) {
        lastErr = new Error('upstream ' + r.status);
        try { await r.arrayBuffer(); } catch (e) { /* ignore */ }
        continue;
      }
      const body = await r.text();
      if (r.status === 200) {
        subtitleCache.set(target, { body, expires: Date.now() + SUBTITLE_CACHE_TTL });
      }
      res.writeHead(r.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...corsHeaders(),
      });
      return res.end(body);
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  log(`[subtitle] proxy error: ${lastErr && lastErr.message}`);
  sendJson(res, 502, { code: -502, message: '字幕加载失败：' + (lastErr && lastErr.message) });
}

/* ------------------------------------------------------------------
 * 1.4 视频流代理
 *     B 站 CDN 有防盗链：视频地址的 Referer 必须是 bilibili.com，
 *     否则返回 403（浏览器就会报“地址不支持”）。
 *     浏览器侧无法伪造 Referer，因此由本地服务器代为请求（带 bilibili
 *     Referer + UA），并把响应（含 Range / 206 分片）原样转发给播放器。
 * ------------------------------------------------------------------ */
const VIDEO_HOST_OK = (host) =>
  // playurl 在海外出口会返回此 Akamai 主机；只放行已确认的精确域名。
  /^upos-hz-mirrorakam\.akamaized\.net$/i.test(host) ||
  /(^|\.)bilivideo\.com$/i.test(host) ||
  /(^|\.)bilivideo\.cn$/i.test(host) ||
  /(^|\.)mcdn\.bilivideo\.cn$/i.test(host) ||
  /(^|\.)edge\.mountaintoys\.cn$/i.test(host) ||
  /(^|\.)hdslb\.com$/i.test(host);

// 每个 CDN 域名只记一次请求日志，避免被 Range 分片请求刷屏
const videoProxyLoggedHosts = new Set();

async function handleVideoProxy(req, res, url) {
  const target = String(url.searchParams.get('url') || '');
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return sendJson(res, 400, { code: -400, message: 'invalid video url' });
  }
  if (!/^https?:$/.test(parsed.protocol) || !VIDEO_HOST_OK(parsed.hostname)) {
    return sendJson(res, 403, { code: -403, message: 'only Bilibili video domains allowed' });
  }

  // alt = backup CDN urls from client (durl[0].backup_url); any healthy one wins.
  const altParam = String(url.searchParams.get('alt') || '');
  const candidates = [target];
  if (altParam) {
    altParam.split('|').forEach(function (a) {
      try {
        const u = new URL(a);
        if (/^https?:$/.test(u.protocol) && VIDEO_HOST_OK(u.hostname) && a !== target) {
          candidates.push(a);
        }
      } catch (e) { /* ignore bad backup */ }
    });
  }

  /*
   * 客户端断开时中止上游请求 —— 但必须挂在 **res** 上，不能挂 req。
   * Node 16+ 里 IncomingMessage 的 'close' 表示"这个请求读完了"，
   * 挂在它上面会在正常传输途中就把上游 fetch 掐断：片段被剪短，
   * 浏览器报 ERR_CONTENT_LENGTH_MISMATCH，dash.js 那一片段失败 →
   * 播放卡住一直转圈，手动拖一下进度条（重新请求该片段）才好。
   * res 的 'close' 才是"连接真的没了"。
   */
  const ac = new AbortController();
  res.on('close', function () {
    if (!res.writableEnded) ac.abort();
  });

  let upstream = null;
  let chosenHost = parsed.hostname;
  let lastErr = null;
  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    const resp = await fetchVideoUpstream(cand, req, ac.signal);
    if (resp) {
      upstream = resp;
      try { chosenHost = new URL(cand).hostname; } catch (e) { chosenHost = parsed.hostname; }
      break;
    }
    lastErr = new Error('candidate exhausted: ' + cand);
  }

  if (!upstream) {
    log('[video-proxy] error: ' + (lastErr && lastErr.message));
    if (!res.headersSent) {
      sendJson(res, 502, { code: -502, message: 'video proxy failed: ' + (lastErr && lastErr.message) });
    } else {
      res.end();
    }
    return;
  }

  try {
    const respHeaders = {
      'Cache-Control': 'no-store',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
      'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
      ...corsHeaders(),
    };
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) respHeaders['Content-Length'] = contentLength;
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) respHeaders['Content-Range'] = contentRange;

    if (!videoProxyLoggedHosts.has(chosenHost)) {
      videoProxyLoggedHosts.add(chosenHost);
      log(
        '[video-proxy] ' + req.method + ' ' + chosenHost + ' http=' + upstream.status +
        ' range=' + (req.headers.range ? 'yes' : 'no') +
        (candidates.length > 1 ? ' candidates=' + candidates.length : '')
      );
    }

    if (upstream.status >= 400) {
      let errBody = '';
      try {
        errBody = Buffer.from(await upstream.arrayBuffer())
          .subarray(0, 180)
          .toString('utf8')
          .replace(/\s+/g, ' ')
          .trim();
      } catch (e) { /* ignore */ }
      log('[video-proxy] upstream ' + upstream.status + ' body=' + errBody);
      const errBuf = Buffer.from(errBody || '');
      delete respHeaders['Content-Length'];
      delete respHeaders['Content-Range'];
      respHeaders['Content-Length'] = String(errBuf.length);
      res.writeHead(upstream.status, respHeaders);
      return res.end(errBuf);
    }

    res.writeHead(upstream.status, respHeaders);
    if (req.method === 'HEAD') return res.end();

    if (upstream.body) {
      const reader = upstream.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    }
    res.end();
  } catch (e) {
    log('[video-proxy] stream error: ' + e.message);
    if (!res.headersSent) {
      sendJson(res, 502, { code: -502, message: 'video stream failed: ' + e.message });
    } else {
      try { res.end(); } catch (_) { /* already ended */ }
    }
  }
}

/** fetch upstream with internal retry on 5xx/429/network jitter. */
async function fetchVideoUpstream(target, req, parentSignal) {
  const headers = { 'User-Agent': UA, Referer: BILI_REFERER };
  if (req.headers.range) headers.Range = String(req.headers.range);
  const MAX_TRIES = 3;
  let lastErr = null;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    if (attempt > 0) await new Promise(function (r) { setTimeout(r, 300 * attempt); });
    const controller = new AbortController();
    const onClose = function () { controller.abort(); };
    parentSignal.addEventListener('abort', onClose, { once: true });
    try {
      const resp = await fetch(target, {
        headers: headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      if (resp.status >= 500 || resp.status === 429) {
        lastErr = new Error('upstream ' + resp.status);
        try { await resp.arrayBuffer(); } catch (e) { /* ignore */ }
        continue;
      }
      return resp;
    } catch (e) {
      lastErr = e;
      continue;
    } finally {
      parentSignal.removeEventListener('abort', onClose);
    }
  }
  return null;
}
/** 弹幕分段抓取：5xx / 429 / 网络抖动内部重试几次，吸收官方接口偶发不稳定 */
async function fetchDanmakuUpstream(fullUrl, headers) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300 * attempt));
    try {
      const r = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(12_000) });
      if (r.status >= 500 || r.status === 429) {
        lastErr = new Error('upstream ' + r.status);
        try { await r.arrayBuffer(); } catch (e) { /* ignore */ }
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  throw lastErr || new Error('danmaku upstream failed');
}

/* ------------------------------------------------------------------
 * 弹幕 protobuf 解码：B 站 dm/web/seg.so 返回 protobuf 二进制，
 * 这里用手写的极简 protobuf 解码器解析为前端需要的 {elems:[...]} 结构，
 * 不依赖任何第三方库（protobuf wire 格式本身很简单）。
 * 字段对照（bilibili.community.service.dm.v1.DanmakuElem）：
 *   id(1) progress(2,ms) mode(3) fontsize(4) color(5,uint32 RGB)
 *   midHash(6) content(7) ctime(8) weight(9) action(10) pool(11) idStr(12)
 *   attr(13) animation(22) colorful(24)
 * 前端 fetchDanmakuSegments 已按 content/mode/progress/fontsize/color 读取。
 *
 * 注意：这里曾经**整体错位一位**（把 progress 读成字段 3、content 读成 8），
 * 于是每条弹幕的 content 都是空字符串 —— 前端见空就跳过，弹幕一条都不显示，
 * 而且 progress/mode/color 全是别的字段的值。是在对照官方 XML 弹幕接口
 * （x/v1/dm/list.so，`<d p="时间,模式,字号,颜色,...">正文</d>`）逐条比对时发现的。
 * ------------------------------------------------------------------ */
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  let byte;
  do {
    if (pos >= buf.length || shift >= 70n) throw new Error('Invalid protobuf varint');
    byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
  } while (byte & 0x80);
  return { value: result, pos };
}

/** 解析一个 protobuf 消息，返回 { fieldNumber: [{ wireType, value }] }（varint→BigInt，长度型→Uint8Array） */
function parseProtobufFields(buf) {
  const fields = {};
  let pos = 0;
  const n = buf.length;
  while (pos < n) {
    const tag = readVarint(buf, pos);
    pos = tag.pos;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (!field) throw new Error('Invalid protobuf field');
    let value;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.pos;
      value = v.value;
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.pos;
      const l = Number(len.value);
      if (!Number.isSafeInteger(l) || l < 0 || pos + l > n) throw new Error('Truncated protobuf field');
      value = buf.subarray(pos, pos + l);
      pos += l;
    } else if (wireType === 1) {
      value = buf.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === 5) {
      value = buf.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
    if (pos > n) throw new Error('Truncated protobuf field');
    (fields[field] || (fields[field] = [])).push({ wireType, value });
  }
  return fields;
}

function decodeDmSeg(buf) {
  let top;
  try {
    top = parseProtobufFields(Buffer.from(buf));
  } catch (e) {
    log('[dm-seg] 解析失败：' + e.message);
    throw e;
  }
  const elems = top[1] || []; // 字段 1：repeated DanmakuElem（长度型）
  const out = [];
  for (let i = 0; i < elems.length; i++) {
    try {
      const raw = elems[i].value;
      const f = parseProtobufFields(raw);
      // 按 wire type 取值，避免异常包把 varint 当字符串解析导致崩溃
      const vInt = (fn) => {
        const it = f[fn] && f[fn][0];
        return it && it.wireType === 0 ? Number(it.value) : null;
      };
      const vStr = (fn) => {
        const it = f[fn] && f[fn][0];
        return it && it.wireType === 2 ? Buffer.from(it.value).toString('utf8') : '';
      };
      const id = f[1] && f[1][0].wireType === 0 ? String(f[1][0].value) : '';
      const idStr = vStr(12);
      out.push({
        id: idStr || (id != null ? String(id) : ''),
        progress: vInt(2) != null ? vInt(2) : 0,
        mode: vInt(3) != null ? vInt(3) : 1,
        fontsize: vInt(4) != null ? vInt(4) : 25,
        color: vInt(5) != null ? vInt(5) : 16777215,
        midHash: vStr(6),
        content: vStr(7),
        // 下面几个目前前端用不到，一并解出来备用（弹幕权重 / 池 / 高级弹幕标记）
        ts: vInt(8) != null ? vInt(8) : 0,
        weight: vInt(9) != null ? vInt(9) : 0,
        action: vStr(10),
        pool: vInt(11) != null ? vInt(11) : 0,
        idStr: idStr,
        attr: vInt(13) != null ? vInt(13) : 0,
        animation: vStr(22),
        colorful: vInt(24) != null ? vInt(24) : 0,
      });
    } catch (e) {
      throw new Error('Invalid danmaku element: ' + e.message);
    }
  }
  return out;
}

/* ------------------------------------------------------------------
 * 弹幕分段接口（protobuf → JSON）：见原 1.5 节说明
 * ------------------------------------------------------------------ */
async function handleDanmakuSegments(req, res, url) {
  const metadata = url.pathname === '/api/danmaku/meta';
  if (!rateLimitOk(req.socket.remoteAddress || 'local')) {
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }
  const cid = String(url.searchParams.get('cid') || '').trim();
  const idx = parseInt(url.searchParams.get('segment_index') || '0', 10);
  if (!/^\d+$/.test(cid) || (!metadata && (!Number.isInteger(idx) || idx < 1))) {
    return sendJson(res, 400, { code: -400, message: '参数错误：需要合法的 cid 与 segment_index' });
  }
  const cookie = String(req.headers['x-bili-cookie'] || '');
  const params = new URLSearchParams({
    type: '1', // 1：视频弹幕
    oid: cid,
    segment_index: String(idx),
  });

  const attempts = [];
  if (metadata) {
    params.delete('segment_index');
    attempts.push({ path: '/x/v2/dm/web/view', qs: params.toString() });
  }
  const signedQuery = metadata ? null : await wbiSignQuery(params);
  if (!metadata && signedQuery) {
    attempts.push({ path: '/x/v2/dm/wbi/web/seg.so', qs: signedQuery });
  }
  if (!metadata) attempts.push({ path: '/x/v2/dm/web/seg.so', qs: params.toString() });

  let lastErr = '';
  for (const a of attempts) {
    const headers = { 'User-Agent': UA, Referer: BILI_REFERER, Accept: '*/*' };
    if (cookie) {
      headers.Cookie = cookie;
      if (!cookie.includes('buvid3=')) {
        const finger = await getFingerprintCookies();
        if (finger) headers.Cookie = cookie + '; ' + finger;
      }
    } else {
      const finger = await getFingerprintCookies();
      if (finger) headers.Cookie = finger;
    }
    try {
      const upstream = await fetchDanmakuUpstream(`https://api.bilibili.com${a.path}?${a.qs}`, headers);
      // B 站 CDN 对“该分段没有更多弹幕”返回 304（Not Modified，无响应体）。
      // 仅表示当前段为空，前端仍需读取元数据规定的后续分段。
      if (!metadata && upstream.status === 304) {
        log(`[dm-seg] cid=${cid} seg=${idx} empty(304)`);
        return sendJson(res, 200, { code: 0, message: '0', data: { elems: [] } });
      }
      if (upstream.status !== 200) {
        lastErr = `http=${upstream.status}`;
        continue;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (metadata) {
        const fields = parseProtobufFields(buf);
        const config = fields[4] && fields[4][0];
        const seg = config && config.wireType === 2 ? parseProtobufFields(config.value) : {};
        const total = seg[2] && Number(seg[2][0].value);
        const closed = fields[1] && fields[1][0].value === 1n;
        if (!closed && (!Number.isSafeInteger(total) || total < 1)) throw new Error('Invalid segment count');
        return sendJson(res, 200, { code: 0, data: { total: closed ? 0 : total, closed: !!closed } });
      }
      // 空包仅表示当前时间段没有弹幕。
      const elems = buf.length ? decodeDmSeg(buf) : [];
      log(
        `[dm-seg] cid=${cid} seg=${idx} elems=${elems.length}` +
        (a.path.includes('wbi') ? ' wbi' : ' legacy')
      );
      return sendJson(res, 200, { code: 0, message: '0', data: { elems } });
    } catch (e) {
      lastErr = e.message;
    }
  }
  log(`[dm-seg] cid=${cid} seg=${idx} failed: ${lastErr}`);
  return sendJson(res, 502, { code: -502, message: '弹幕分段获取失败：' + lastErr });
}

/* ------------------------------------------------------------------
 * DASH MPD 生成：B 站 playurl(fnval=4048) 返回非标准 DASH JSON，
 * 这里用 WBI 签名请求并转换为标准 MPD，交由 dash.js 播放。
 * 视频/音频分段经 /api/video 本地代理（带正确 Referer）转发。
 * ------------------------------------------------------------------ */
function escXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[c]);
}

async function fetchBiliDash(bvid, cid, qn, cookie) {
  const params = new URLSearchParams({
    bvid,
    cid,
    qn: String(qn || 80),
    fnval: '4048',
    fnver: '0',
    fourk: '1',
  });
  const signed = await wbiSignQuery(params);
  const qs = signed || params.toString();
  const headers = { 'User-Agent': UA, Referer: BILI_REFERER, Accept: 'application/json, text/plain, */*' };
  if (cookie) {
    headers.Cookie = cookie;
    if (!cookie.includes('buvid3=')) {
      const finger = await getFingerprintCookies();
      if (finger) headers.Cookie = cookie + '; ' + finger;
    }
  } else {
    const finger = await getFingerprintCookies();
    if (finger) headers.Cookie = finger;
  }
  const r = await fetchUpstream('https://api.bilibili.com', '/x/player/wbi/playurl', qs, headers);
  if (r.status !== 200) throw new Error('playurl http=' + r.status);
  const json = safeParse(r.body);
  if (!json || json.code !== 0 || !json.data || !json.data.dash) {
    throw new Error('playurl code=' + (json && json.code) + ' ' + (json && json.message));
  }
  return json.data.dash;
}

function segBaseXml(seg) {
  if (!seg) return '';
  const init = seg.initialization || seg.Initialization;
  const idx = seg.indexRange || seg.IndexRange;
  if (!init || !idx) return '';
  return `<SegmentBase indexRange="${escXml(idx)}"><Initialization range="${escXml(init)}"/></SegmentBase>`;
}

function isPlayableCodec(codecs) {
  const c = String(codecs || '').toLowerCase();
  // 只保留兼容性最好的编码：H.264 视频 + AAC 音频。
  // 浏览器（尤其 Windows 上的 Chrome）普遍不支持 HEVC(hev1/hvc1) 与 AV1(av01) 硬解，
  // dash.js 按带宽选流时容易选中它们导致解码失败 → 原生 video:error → 播放器降级。
  return c.startsWith('avc1') || c.startsWith('mp4a');
}

/**
 * 生成 MPD。
 * @param {object} dash  playurl 返回的 dash 数据
 * @param {string} origin 本服务的来源（如 http://127.0.0.1:4173）
 *   BaseURL 写成**绝对地址**：前端会把 MPD 以 blob: 交给 dash.js（为了带凭据拉取），
 *   blob 里的相对路径没法解析，只能用绝对地址。
 */
function buildMpd(dash, origin) {
  const duration = Number(dash.duration) || 0;
  const mediaPresentationDuration = duration > 0 ? ` mediaPresentationDuration="PT${duration}S"` : '';
  let videoReps = (dash.video || []).filter((v) => isPlayableCodec(v.codecs));
  // 兜底：万一接口未返回 H.264 流（极少见），保留全部以免无可用清晰度
  if (!videoReps.length) videoReps = dash.video || [];
  videoReps = videoReps.map((v) => {
    const alts = [v.baseUrl].concat(v.backup_url || []).filter(Boolean);
    const base = origin + '/api/video?url=' + encodeURIComponent(alts[0]) +
      (alts.length > 1 ? '&alt=' + encodeURIComponent(alts.slice(1).join('|')) : '');
    const sb = segBaseXml(v.SegmentBase || v.segmentBase);
    return (
      `<Representation id="${escXml(v.id)}" bandwidth="${Number(v.bandwidth) || 0}" codecs="${escXml(v.codecs || '')}" ` +
      `mimeType="video/mp4" width="${Number(v.width) || 0}" height="${Number(v.height) || 0}" ` +
      `frameRate="${Number(v.frameRate) || 30}">` +
      `<BaseURL>${escXml(base)}</BaseURL>` +
      sb +
      `</Representation>`
    );
  }).join('');

  let audioReps = (dash.audio || []).filter((a) => isPlayableCodec(a.codecs));
  if (!audioReps.length) audioReps = dash.audio || [];
  audioReps = audioReps.map((a) => {
    const alts = [a.baseUrl].concat(a.backup_url || []).filter(Boolean);
    const base = origin + '/api/video?url=' + encodeURIComponent(alts[0]) +
      (alts.length > 1 ? '&alt=' + encodeURIComponent(alts.slice(1).join('|')) : '');
    const sb = segBaseXml(a.SegmentBase || a.segmentBase);
    return (
      `<Representation id="${escXml(a.id)}" bandwidth="${Number(a.bandwidth) || 0}" codecs="${escXml(a.codecs || '')}" ` +
      `mimeType="audio/mp4" audioSamplingRate="${Number(a.audioSamplingRate) || 0}">` +
      `<BaseURL>${escXml(base)}</BaseURL>` +
      sb +
      `</Representation>`
    );
  }).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" ` +
    `type="static" minBufferTime="PT4S"${mediaPresentationDuration}>\n` +
    `<Period start="PT0S" id="0">\n` +
    `<AdaptationSet id="0" contentType="video" segmentAlignment="true" par="16:9">\n` +
    videoReps + `\n` +
    `</AdaptationSet>\n` +
    `<AdaptationSet id="1" contentType="audio" segmentAlignment="true">\n` +
    audioReps + `\n` +
    `</AdaptationSet>\n` +
    `</Period>\n</MPD>`;
}

async function handleDashMpd(req, res, url) {
  const bvid = String(url.searchParams.get('bvid') || '').trim();
  const cid = String(url.searchParams.get('cid') || '').trim();
  const qn = parseInt(url.searchParams.get('qn') || '80', 10);
  const cookie = String(req.headers['x-bili-cookie'] || url.searchParams.get('ck') || '');
  if (!/^BV[0-9A-Za-z]+$/.test(bvid) || !/^\d+$/.test(cid)) {
    return sendJson(res, 400, { code: -400, message: '参数错误：需要合法的 bvid 与 cid' });
  }
  if (!rateLimitOk(req.socket.remoteAddress || 'local')) {
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }
  try {
    const dash = await fetchBiliDash(bvid, cid, qn, cookie);
    if (!dash || !dash.video || !dash.video.length) {
      return sendJson(res, 502, { code: -502, message: '未获取到 DASH 流' });
    }
    const proto = req.socket && req.socket.encrypted ? 'https' : 'http';
    const origin = proto + '://' + (req.headers.host || '127.0.0.1');
    const mpd = buildMpd(dash, origin);
    const vKeep = (dash.video || []).filter((v) => isPlayableCodec(v.codecs)).length || (dash.video || []).length;
    const aKeep = (dash.audio || []).filter((a) => isPlayableCodec(a.codecs)).length || (dash.audio || []).length;
    log(`[dash.mpd] bvid=${bvid} cid=${cid} video=${vKeep}/${dash.video.length} audio=${aKeep}/${(dash.audio || []).length}`);
    res.writeHead(200, {
      'Content-Type': 'application/dash+xml; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    });
    return res.end(mpd);
  } catch (e) {
    log(`[dash.mpd] error: ${e.message}`);
    return sendJson(res, 502, { code: -502, message: 'DASH 生成失败：' + e.message });
  }
}

/* ------------------------------------------------------------------
 * 1.1 浏览器设备指纹 Cookie（buvid3 / buvid4）
 *     某些网络环境下，B 站风控要求请求携带这些“设备指纹”Cookie。
 *     服务器首次使用时自动从官方接口获取一次并缓存，模拟真实浏览器行为。
 * ------------------------------------------------------------------ */
const FINGER_COOKIE_TTL_MS = 24 * 3600 * 1000;
let fingerCache = { cookies: '', fetchedAt: 0 };

async function getFingerprintCookies() {
  if (fingerCache.cookies && Date.now() - fingerCache.fetchedAt < FINGER_COOKIE_TTL_MS) {
    return fingerCache.cookies;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': UA, Referer: BILI_REFERER },
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    const b3 = json?.data?.b_3 || '';
    const b4 = json?.data?.b_4 || '';
    if (b3 && b4) {
      fingerCache = {
        cookies: `buvid3=${b3}; buvid4=${b4}; b_nut=${Math.round(Date.now() / 1000)}`,
        fetchedAt: Date.now(),
      };
    }
  } catch {
    /* 拿不到指纹就继续用客户端提供的 Cookie */
  }
  return fingerCache.cookies;
}

/* ------------------------------------------------------------------
 * 1.2 扫码登录（B 站 Web 二维码登录）
 *     流程：/api/qr/generate 生成二维码 -> 用户用 B 站 App 扫码确认
 *           -> /api/qr/poll 轮询；成功时服务端从 Set-Cookie 中截获
 *           SESSDATA 等会话 Cookie 交给前端，前端存好即可直接使用。
 *     该方式无需复制粘贴任何配置，也无需开放平台应用凭证。
 * ------------------------------------------------------------------ */

/** 用 Node https 发起 GET，返回 { status, headers, body }（可读取 Set-Cookie 数组） */
function httpsGet(url, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      u,
      {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Referer: BILI_REFERER,
          Accept: 'application/json, text/plain, */*',
          ...(headers || {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    req.on('error', reject);
    req.setTimeout(15_000, () => req.destroy(new Error('请求超时')));
    req.end();
  });
}

async function handleQrGenerate(res) {
  if (!rateLimitOk('qr-generate')) {
    log('[qr] generate rejected by rate limit');
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }
  const finger = await getFingerprintCookies();
  try {
    const r = await httpsGet('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
      Cookie: finger,
    });
    const json = safeParse(r.body);
    if (!json || json.code !== 0 || !json.data?.qrcode_key) {
      log(`[qr] generate failed: code=${json?.code} message=${json?.message} http=${r.status}`);
      return sendJson(res, 200, { code: json?.code || -1, message: json?.message || '二维码生成失败' });
    }
    log(`[qr] generate ok key=${json.data.qrcode_key}`);
    return sendJson(res, 200, {
      code: 0,
      data: { qrcode_key: json.data.qrcode_key, url: json.data.url },
    });
  } catch (e) {
    log(`[qr] generate error: ${e.message}`);
    return sendJson(res, 502, { code: -502, message: '二维码生成失败：' + e.message });
  }
}

/** 从 Set-Cookie 数组里提取登录所需的会话 Cookie（只保留必要字段） */
function extractLoginCookies(setCookieArray) {
  const arr = Array.isArray(setCookieArray) ? setCookieArray : setCookieArray ? [setCookieArray] : [];
  const keep = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3', 'buvid4', 'b_nut'];
  const found = [];
  for (const c of arr) {
    const semi = c.indexOf(';');
    const pair = (semi > 0 ? c.slice(0, semi) : c).trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (keep.includes(name)) found.push(`${name}=${pair.slice(eq + 1).trim()}`);
  }
  return found.join('; ');
}

async function handleQrPoll(req, res, url) {
  if (!rateLimitOk('qr-poll')) {
    log('[qr] poll rejected by rate limit');
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }
  const key = String(url.searchParams.get('key') || '').trim();
  if (!key) return sendJson(res, 400, { code: -400, message: '缺少 qrcode_key' });
  const finger = await getFingerprintCookies();
  try {
    const r = await httpsGet(
      `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
      { Cookie: finger }
    );
    const json = safeParse(r.body);
    if (!json || typeof json.code !== 'number') {
      log(`[qr] poll bad response http=${r.status} body=${String(r.body).slice(0, 200)}`);
      return sendJson(res, 502, { code: -502, message: '扫码接口返回异常' });
    }
    // 注意：根 code=0 仅代表请求成功；真正的扫码状态在 data.code 中
    //   data.code：0=登录成功 | 86090=已扫码待确认 | 86101=未扫码 | 86038=已过期
    const data = json.data || {};
    const stateCode = typeof data.code === 'number' ? data.code : json.code;
    const result = { code: stateCode, message: data.message || json.message || '' };
    if (stateCode === 0) {
      // 登录成功：官方通过 Set-Cookie 下发 SESSDATA 等会话 Cookie
      let cookie = extractLoginCookies(r.headers['set-cookie']);
      // 兜底：若轮询响应没有携带 Cookie，尝试跟随官方 success 跳转链接补取
      if (!cookie.includes('SESSDATA=') && data.url) {
        try {
          const follow = await httpsGet(data.url, { Cookie: finger });
          const extra = extractLoginCookies(follow.headers['set-cookie']);
          if (extra.includes('SESSDATA=')) {
            log('[qr] poll SUCCESS via follow url fallback');
            cookie = extra;
          }
        } catch (e) {
          log(`[qr] follow url fallback failed: ${e.message}`);
        }
      }
      if (!cookie.includes('SESSDATA=')) {
        log(
          `[qr] poll SUCCESS but no SESSDATA. set-cookie=${JSON.stringify(r.headers['set-cookie'])} ` +
          `body=${String(r.body).slice(0, 300)}`
        );
        return sendJson(res, 502, { code: -502, message: '登录成功，但未能获取到会话 Cookie' });
      }
      log(`[qr] poll SUCCESS key=${key} cookieLen=${cookie.length}`);
      result.cookie = cookie;
      result.refreshUrl = data.url || '';
    } else {
      log(`[qr] poll key=${key} -> code=${stateCode} ${result.message}`);
    }
    return sendJson(res, 200, result);
  } catch (e) {
    log(`[qr] poll error: ${e.message}`);
    return sendJson(res, 502, { code: -502, message: '扫码轮询失败：' + e.message });
  }
}

/* ------------------------------------------------------------------
 * 2. 基础频率限制（防止误用 / 滥用）
 * ------------------------------------------------------------------ */
const RATE_WINDOW_MS = 10_000;
// 弹幕分段需要按顺序拉多个包（长视频可达数十包），放宽到 120 次/10s；
// 该限制只是本地保护，B 站自身仍有独立的接口风控。
const RATE_MAX = 120;
const rateBuckets = new Map();

function rateLimitOk(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  // 顺带清理过期桶，避免内存无限增长
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }
  return bucket.count <= RATE_MAX;
}

/* ------------------------------------------------------------------
 * 3. WBI 签名（仅作为接口返回 412 风控拦截时的重试手段）
 *    算法来自 B 站公开资料（bilibili-API-collect 的官方 JS 示例）。
 * ------------------------------------------------------------------ */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];
let wbiCache = { imgKey: '', subKey: '', fetchedAt: 0 };

const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

/** 从 nav 返回的 URL 中提取 img/sub key（去掉路径与扩展名） */
function keyFromUrl(u) {
  const name = u.split('/').pop() || '';
  return name.replace(/\.(png|webp|jpg)$/i, '');
}

async function getWbiKeys() {
  if (wbiCache.imgKey && Date.now() - wbiCache.fetchedAt < 3600_000) return wbiCache;
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'User-Agent': UA, Referer: BILI_REFERER },
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    const img = json?.data?.wbi_img?.img_url || '';
    const sub = json?.data?.wbi_img?.sub_url || '';
    if (img && sub) {
      wbiCache = { imgKey: keyFromUrl(img), subKey: keyFromUrl(sub), fetchedAt: Date.now() };
    }
  } catch {
    /* 拿不到就保留旧密钥（可能为空，则放弃签名重试） */
  }
  return wbiCache;
}

function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((i) => orig[i]).join('').slice(0, 32);
}

/** 返回追加了 wts / w_rid 的查询字符串；密钥缺失时返回 null */
async function wbiSignQuery(params) {
  const { imgKey, subKey } = await getWbiKeys();
  if (!imgKey || !subKey) return null;
  const mixinKey = getMixinKey(imgKey + subKey);
  const wts = Math.round(Date.now() / 1000);
  const chrFilter = /[!'()*]/g;
  const entries = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const query = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v)).replace(chrFilter, '')}`)
    .join('&');
  const wRid = md5(query + mixinKey);
  return `${query}&w_rid=${wRid}&wts=${wts}`;
}

/* ------------------------------------------------------------------
 * 4. OAuth 会话（可选：需在 B 站开放平台注册应用并配置环境变量）
 *    流程：授权页 -> 回调 code -> 换 access_token -> 存内存会话
 *    access_token 通过 access_key 参数访问 B 站 APP 鉴权接口。
 * ------------------------------------------------------------------ */
const oauth = {
  clientId: process.env.BILINEST_OAUTH_CLIENT_ID || '',
  clientSecret: process.env.BILINEST_OAUTH_CLIENT_SECRET || '',
  // 默认回调地址在端口确定后再填充（端口被占用顺延时必须跟着走），
  // 也可用 BILINEST_OAUTH_REDIRECT_URI 显式覆盖。
  redirectUri: process.env.BILINEST_OAUTH_REDIRECT_URI || '',
};
oauth.enabled = Boolean(oauth.clientId && oauth.clientSecret);

const oauthStates = new Map();   // state -> createdAt
const oauthClaims = new Map();   // claimToken -> { sid, createdAt }（一次性领取）
const oauthSessions = new Map(); // sid -> { accessToken, refreshToken, expiresAt }

/** 会话令牌过期前 2 分钟自动续期；续期失败则删除会话 */
async function resolveOauthToken(sid) {
  const s = oauthSessions.get(sid);
  if (!s) return null;
  if (s.expiresAt - Date.now() > 120_000) return s.accessToken;
  if (!s.refreshToken) {
    oauthSessions.delete(sid);
    return null;
  }
  try {
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: s.refreshToken,
    });
    const res = await fetch('https://passport.bilibili.com/x/passport-login/oauth2/token', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json();
    if (json?.code === 0 && json?.data?.access_token) {
      s.accessToken = json.data.access_token;
      if (json.data.refresh_token) s.refreshToken = json.data.refresh_token;
      const ttl = Number(json.data.expires_in) || 0;
      s.expiresAt = Date.now() + (ttl > 1000 ? ttl * 1000 : 30 * 24 * 3600 * 1000);
      return s.accessToken;
    }
  } catch {
    /* 刷新失败走下面删除会话 */
  }
  oauthSessions.delete(sid);
  return null;
}

/* ------------------------------------------------------------------
 * 5. HTTP 工具
 * ------------------------------------------------------------------ */
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Bili-Cookie, X-Bili-Access-Key, X-Bilinest-Sid, Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(),
  });
  res.end(JSON.stringify(obj));
}

function sendRedirect(res, location) {
  res.writeHead(302, { Location: location, ...corsHeaders() });
  res.end();
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function sendHtml(res, status, message) {
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>BiliNest</title>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:80px auto;line-height:1.7">
<h2>BiliNest</h2><p>${escHtml(message)}</p>
<p><a href="/">返回应用</a></p></body></html>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/* ------------------------------------------------------------------
 * 6. B 站 API 代理
 * ------------------------------------------------------------------ */
async function fetchUpstream(base, apiPath, params, headers) {
  const qs = typeof params === 'string' ? params : params.toString();
  const url = `${base}${apiPath}${qs ? '?' + qs : ''}`;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), redirect: 'follow' });
    return {
      status: res.status,
      body: await res.text(),
      contentType: res.headers.get('content-type') || 'application/json; charset=utf-8',
    };
  } catch (err) {
    return {
      status: 502,
      body: JSON.stringify({ code: -502, message: '上游请求失败：' + err.message }),
      contentType: 'application/json; charset=utf-8',
    };
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 从 URL 里安全地取出域名（用于日志，不打印完整签名地址） */
function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

async function proxyBiliApi(req, res, url) {
  const apiPath = url.pathname.slice('/api/bili'.length);
  const upstreamBase = API_ROUTES.get(apiPath);
  if (!upstreamBase) {
    return sendJson(res, 403, { code: -403, message: '该接口不在允许列表中' });
  }
  if (!rateLimitOk(req.socket.remoteAddress || 'local')) {
    return sendJson(res, 429, { code: -429, message: '请求过于频繁，请稍后再试' });
  }

  // 凭据来源：请求头（浏览器端 localStorage 中的 Cookie）或 OAuth 会话
  const cookie = String(req.headers['x-bili-cookie'] || '');
  let accessKey = String(req.headers['x-bili-access-key'] || '');
  const sid = String(req.headers['x-bilinest-sid'] || '');
  if (sid) {
    const token = await resolveOauthToken(sid);
    if (token) {
      accessKey = token;
    } else {
      return sendJson(res, 401, { code: -101, message: 'OAuth 会话已失效，请重新登录' });
    }
  }

  // 组装查询参数（APP 鉴权要求 access_key 尽量靠前）
  const params = new URLSearchParams();
  if (accessKey) params.set('access_key', accessKey);
  for (const [k, v] of url.searchParams) params.append(k, v);

  const headers = {
    'User-Agent': UA,
    Referer: BILI_REFERER,
    Accept: 'application/json, text/plain, */*',
  };
  if (cookie) {
    headers.Cookie = cookie;
    // 客户端未提供设备指纹时自动补上（模拟真实浏览器，降低 412 概率）
    if (!cookie.includes('buvid3=')) {
      const finger = await getFingerprintCookies();
      if (finger) headers.Cookie = cookie + '; ' + finger;
    }
  } else {
    const finger = await getFingerprintCookies();
    if (finger) headers.Cookie = finger;
  }

  let { status, body, contentType } = await fetchUpstream(upstreamBase, apiPath, params, headers);
  const parsed = safeParse(body);
  let retriedWbi = false;

  // 首请求未签名时，B 站可能返回 412 / -412 / -400（请求参数错误）/ -403；
  // 只要接口支持 WBI，就用签名重试一次（尤其 playurl 常需要 w_rid）
  const wbiRetryable =
    WBI_RETRY_PATHS.has(apiPath) &&
    (status === 412 || parsed?.code === -412 || parsed?.code === -400 || parsed?.code === -403);
  if (wbiRetryable) {
    retriedWbi = true;
    const signedQuery = await wbiSignQuery(params);
    if (signedQuery) {
      ({ status, body, contentType } = await fetchUpstream(upstreamBase, apiPath, signedQuery, headers));
    }
  }

  // 请求日志：记录接口、HTTP 状态、B 站 code 与关键信息，便于排查播放失败等问题
  const final = safeParse(body);
  let detail = '';
  if (apiPath === '/x/player/wbi/playurl') {
    const d = final && final.data;
    detail =
      ` qn=${d && d.quality != null ? d.quality : '-'}` +
      ` durl=${d && Array.isArray(d.durl) ? d.durl.length : 0}` +
      ` host=${d && d.durl && d.durl[0] ? safeHost(d.durl[0].url) : '-'}`;
  }
  const codeForLog = final && final.code !== undefined ? final.code : status;
  const msgForLog = final && final.message ? String(final.message).slice(0, 100) : '';
  log(
    `[api] ${req.method} ${apiPath} http=${status}` +
    (retriedWbi ? ' wbiRetry=yes' : '') +
    ` code=${codeForLog}` +
    (msgForLog && msgForLog !== '0' && msgForLog !== 'success' ? ` msg=${msgForLog}` : '') +
    detail
  );

  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}

/* ------------------------------------------------------------------
 * 7. OAuth 路由
 * ------------------------------------------------------------------ */
function handleOAuthLogin(res) {
  if (!oauth.enabled) {
    return sendJson(res, 503, {
      code: -503,
      message: '未配置 OAuth 应用凭证（BILINEST_OAUTH_CLIENT_ID / BILINEST_OAUTH_CLIENT_SECRET）',
    });
  }
  const state = crypto.randomBytes(16).toString('hex');
  oauthStates.set(state, Date.now());
  const authorizeUrl =
    'https://account.bilibili.com/pc/account-pc/auth/oauth' +
    `?client_id=${encodeURIComponent(oauth.clientId)}` +
    `&gourl=${encodeURIComponent(oauth.redirectUri)}` +
    `&state=${encodeURIComponent(state)}`;
  sendRedirect(res, authorizeUrl);
}

async function handleOAuthCallback(res, url) {
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  const createdAt = oauthStates.get(state);
  oauthStates.delete(state);
  if (!code || !createdAt || Date.now() - createdAt > 10 * 60_000) {
    return sendHtml(res, 400, 'OAuth 回调参数无效或已过期，请回到应用重新发起登录。');
  }
  try {
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      grant_type: 'authorization_code',
      code,
    });
    const tokenRes = await fetch('https://passport.bilibili.com/x/passport-login/oauth2/token', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const json = await tokenRes.json();
    if (json?.code !== 0 || !json?.data?.access_token) {
      throw new Error(`B 站返回错误：${json?.message || json?.code || '未知'}`);
    }
    const d = json.data;
    const sid = crypto.randomBytes(24).toString('hex');
    const ttl = Number(d.expires_in) || 0;
    oauthSessions.set(sid, {
      accessToken: d.access_token,
      refreshToken: d.refresh_token || '',
      expiresAt: Date.now() + (ttl > 1000 ? ttl * 1000 : 30 * 24 * 3600 * 1000),
    });
    const claim = crypto.randomBytes(24).toString('hex');
    oauthClaims.set(claim, { sid, createdAt: Date.now() });
    sendRedirect(res, `/oauth_done.html?claim=${claim}`);
  } catch (err) {
    sendHtml(res, 502, 'OAuth 换取令牌失败：' + escHtml(err.message));
  }
}

function handleOAuthClaim(res, url) {
  const token = url.searchParams.get('token') || '';
  const claim = oauthClaims.get(token);
  oauthClaims.delete(token);
  if (!claim || Date.now() - claim.createdAt > 5 * 60_000) {
    return sendJson(res, 404, { code: -404, message: '领取令牌无效或已过期' });
  }
  if (!oauthSessions.has(claim.sid)) {
    return sendJson(res, 401, { code: -101, message: '会话不存在' });
  }
  sendJson(res, 200, { code: 0, data: { sid: claim.sid } });
}

/* ------------------------------------------------------------------
 * 8. 静态文件服务
 * ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { code: -400, message: '非法路径' });
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { code: -403, message: '禁止访问' });
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      if (err.code === 'ENOENT') return sendJson(res, 404, { code: -404, message: '页面不存在' });
      return sendJson(res, 500, { code: -500, message: '读取文件失败' });
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

/* ------------------------------------------------------------------
 * 9. 启动
 * ------------------------------------------------------------------ */
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  void (async () => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders());
        return res.end();
      }
      // 只读接口之外，仅放行白名单里的本机写接口
      const POST_PATHS = new Set(['/api/state/backup', '/api/update/apply']);
      if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && POST_PATHS.has(url.pathname))) {
        return sendJson(res, 405, { code: -405, message: '仅支持 GET 请求' });
      }
      if (url.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, app: 'bilinest', oauthEnabled: oauth.enabled, version: 1, appVersion: APP_VERSION });
      }
      // 版本更新：查询 GitHub 最新 release（服务端代理，前端不碰跨域；结果缓存 10 分钟）
      if (url.pathname === '/api/update/check') {
        try {
          const data = await checkUpdate(url.searchParams.get('force') === '1');
          return sendJson(res, 200, data);
        } catch (e) {
          return sendJson(res, 200, {
            ok: false,
            message: e.message || '检查更新失败',
            current: APP_VERSION,
            canGitPull: IS_GIT_CHECKOUT,
            htmlUrl: `https://github.com/${UPDATE_REPO}/releases`
          });
        }
      }
      /*
       * 一键更新：git 检出走 git pull；安装版 / 便携版下载发布包就地替换文件。
       * 两条路都是"服务端自己动手"，前端只负责等它重启回来再刷新页面 ——
       * 不再把用户丢到 GitHub 的下载页（那样等于让用户自己装一遍）。
       * 重启后端口不变，前端会轮询 /api/health，等它回来就刷新页面（于是新前端也一起生效）。
       */
      if (url.pathname === '/api/update/apply') {
        if (!isSameOriginRequest(req)) {
          return sendJson(res, 403, { ok: false, message: '仅允许本机同源请求' });
        }
        if (IS_GIT_CHECKOUT) {
          const pulled = await gitPull();
          if (!pulled.ok) return sendJson(res, 200, pulled);
          const restarting = restartServerSoon();
          return sendJson(res, 200, { ok: true, mode: 'git', changed: pulled.changed, output: pulled.output, restarting });
        }
        try {
          const done = await selfUpdateFromRelease();
          if (!done.ok) return sendJson(res, 200, done);
          const restarting = restartServerSoon();
          return sendJson(res, 200, Object.assign({}, done, { restarting }));
        } catch (e) {
          log('[update] 自动更新失败：' + (e && e.message ? e.message : e));
          return sendJson(res, 200, { ok: false, message: '自动更新失败：' + ((e && e.message) || e) });
        }
      }
      // 客户端状态备份（仅供换环境时无感迁移）：仅同源可读写
      if (url.pathname === '/api/state/backup') {
        if (!isSameOriginRequest(req)) {
          return sendJson(res, 403, { code: -403, message: '仅允许本应用页面访问' });
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          let state = null;
          let savedAt = 0;
          try {
            const parsed = JSON.parse(fs.readFileSync(STATE_BACKUP_FILE, 'utf8'));
            if (parsed && parsed.state && parsed.state.v === 1) {
              state = parsed.state;
              savedAt = Number(parsed.savedAt) || 0;
            }
          } catch { /* 没有备份或文件损坏：按“无备份”处理 */ }
          return sendJson(res, 200, { ok: true, exists: !!state, savedAt, state });
        }
        const body = await readJsonBody(req, STATE_BACKUP_LIMIT);
        if (body && body.clear === true) {
          try { fs.unlinkSync(STATE_BACKUP_FILE); } catch { /* 本来就没有备份 */ }
          return sendJson(res, 200, { ok: true, cleared: true });
        }
        if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object' || body.state.v !== 1) {
          return sendJson(res, 400, { code: -400, message: '备份内容格式不正确' });
        }
        // 旧的那一份不上传：避免"另一个浏览器里停了几天的快照"把较新的备份覆盖掉。
        // 两边都带时间戳时才比较；任一侧缺失（旧版本数据）一律放行，保持宽容。
        const incomingTs = Number(body.state.updatedAt) || 0;
        try {
          const cur = JSON.parse(fs.readFileSync(STATE_BACKUP_FILE, 'utf8'));
          const curTs = Number(cur && cur.state && cur.state.updatedAt) || 0;
          if (incomingTs && curTs && incomingTs < curTs) {
            return sendJson(res, 200, { ok: true, savedAt: Number(cur.savedAt) || 0, kept: 'newer' });
          }
        } catch { /* 没有旧备份（或文件损坏）：正常写入 */ }
        const savedAt = Date.now();
        try {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          // 先写临时文件再改名：避免写一半被读到（原子替换）
          const tmp = STATE_BACKUP_FILE + '.tmp';
          fs.writeFileSync(tmp, JSON.stringify({ savedAt, state: body.state }), 'utf8');
          fs.renameSync(tmp, STATE_BACKUP_FILE);
        } catch (e) {
          return sendJson(res, 500, { code: -500, message: '备份写入失败：' + e.message });
        }
        return sendJson(res, 200, { ok: true, savedAt });
      }
      // 扫码登录：生成二维码 / 轮询扫码状态
      if (url.pathname === '/api/qr/generate') return await handleQrGenerate(res);
      if (url.pathname === '/api/qr/poll') return await handleQrPoll(req, res, url);
      // 字幕代理（仅限 hdslb.com）
      if (url.pathname === '/api/subtitle') return await handleSubtitleProxy(res, url);
      // 弹幕分段（protobuf 解码为 JSON，见 1.5 节）
      if (url.pathname === '/api/danmaku/segments' || url.pathname === '/api/danmaku/meta') return await handleDanmakuSegments(req, res, url);
      // DASH MPD（B 站 playurl → 标准 MPD，供 dash.js 播放）
      if (url.pathname === '/api/dash.mpd') return await handleDashMpd(req, res, url);
      // 视频流代理（B 站 CDN 防盗链：浏览器直连会被 403，见 handleVideoProxy）
      if (url.pathname === '/api/video') return await handleVideoProxy(req, res, url);
      // 本机“停止服务”入口：只允许来自 127.0.0.1 / localhost 的请求
      if (url.pathname === '/api/shutdown') {
        const host = String(req.headers.host || '');
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
          return sendJson(res, 403, { code: -403, message: '仅允许本机调用' });
        }
        sendJson(res, 200, { ok: true, message: 'BiliNest 服务已停止' });
        log('[server] shutdown requested, exiting…');
        setTimeout(() => {
          server.close();
          removePortFile();
          process.exit(0);
        }, 300);
        return;
      }
      if (url.pathname.startsWith('/api/bili/')) {
        return await proxyBiliApi(req, res, url);
      }
      if (url.pathname === '/api/oauth/login') return handleOAuthLogin(res);
      if (url.pathname === '/api/oauth/callback') return await handleOAuthCallback(res, url);
      if (url.pathname === '/api/oauth/claim') return handleOAuthClaim(res, url);
      if (url.pathname.startsWith('/api/')) {
        return sendJson(res, 404, { code: -404, message: '接口不存在' });
      }
      return serveStatic(req, res, url);
    } catch (err) {
      log(`[server] request error: ${err.message}`);
      if (!res.headersSent) sendJson(res, 500, { code: -500, message: '服务器内部错误' });
    }
  })();
});

/* ------------------------------------------------------------------
 * 9.1 端口兜底启动
 *     默认监听 4173；若该端口已被其它进程（另一个 Node、Vite 预览、
 *     代理软件等）占用，自动顺延尝试 4174、4175 …（最多 50 个）。
 *     最终端口写入 bilinest.port，供启动脚本打开正确地址。
 * ------------------------------------------------------------------ */
const PORT_TRIES = 50;

// 监听成功回调只注册一次：server.listen(port, cb) 的 cb 是 once('listening')，
// 失败的尝试不会移除它，若放在 startServer 里每次重试都会累积，
// 最终成功时会重复触发多次。因此这里单独用 on('listening') 挂载。
server.on('listening', () => {
  const finalPort = server.address().port;
  // OAuth 回调地址跟随实际端口（默认端口被占用顺延时尤其重要）
  if (!oauth.redirectUri) {
    oauth.redirectUri = `http://${HOST}:${finalPort}/api/oauth/callback`;
  }
  writePortFile(finalPort);
  const extra = finalPort === PORT ? '' : `（${PORT} 被占用，已自动顺延）`;
  log(
    `server started at http://${HOST}:${finalPort}${extra}` +
    ` (OAuth ${oauth.enabled ? 'enabled' : 'disabled'})`
  );
});

function startServer(port) {
  server.once('error', (err) => {
    // 已成功监听后的运行时错误不应触发重绑，直接忽略
    if (server.listening) return;
    if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && port < PORT + PORT_TRIES) {
      log(`[port] ${port} 被占用（${err.code}），自动改用 ${port + 1}`);
      startServer(port + 1);
    } else {
      log(`[server] 启动失败：${err.message}`);
      removePortFile();
      process.exit(1);
    }
  });
  server.listen(port, HOST);
}

startServer(PORT);
