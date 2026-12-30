// ==UserScript==
// @name         肉丝转种工具桥 (Rousi Pro Transfer Tool Bridge)
// @namespace    http://rousi.pro/
// @version      1.4.0
// @description  连接本地「Rousi Pro 转种工具」(127.0.0.1)：后台抓取源站详情页（含中文副标题/标题/简介/截图/MediaInfo），一步打开 rousi.pro 自动填全表，人工核对发布。
// @author       Rousi Pro
// @updateURL    https://raw.githubusercontent.com/fandongfox/rousi-pro-transfer/main/rousi-bridge.user.js
// @downloadURL  https://raw.githubusercontent.com/fandongfox/rousi-pro-transfer/main/rousi-bridge.user.js
// @match        *://*/*
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @run-at       document-idle
// ==/UserScript==

/*
 * ================================================================
 * 安装说明
 * ----------------------------------------------------------------
 * 1. 先启动本地服务：双击「启动.bat」，浏览器访问 http://127.0.0.1:8899
 * 2. 在 Tampermonkey（油猴）中新建脚本，把本文件内容整体粘贴并保存。
 *    （脚本同时匹配 127.0.0.1 / localhost / rousi.pro / 各源站：本地转种工具页面打开时
 *     即会上报在线心跳；只开转种工具页面、不打开源站也能显示"在线"。）
 * 3. 无需安装任何旧转种脚本 / 内核：本桥在源站详情页自行抓取标题/简介/截图/MediaInfo，
 *    再跳 rousi.pro/upload 自行填全表，全程独立完成转种草稿。
 * 4. 在浏览器登录源站与 rousi.pro，保持登录态；本桥只与
 *    127.0.0.1 本地服务通信，不上报任何账号或 Cookie。
 * 5. 网络与代理：本桥访问 127.0.0.1 本地服务时始终直连（不传 proxy），
 *    避免代理软件未绕过 127.0.0.1 导致本地页面连不上；仅当访问源站 /
 *    rousi.pro 且本地服务设置中开启了代理时，才按 /api/proxy 配置走代理。
 * ================================================================
 */
(function () {
  'use strict';

  const BRIDGE_VER = '1.4.0';
  console.log('%c[肉丝桥] v' + BRIDGE_VER + ' 已加载 ✓（后台抓详情页+一步填表，请确认此版本号是 1.4.0）',
    'background:#b91c1c;color:#fff;padding:2px 8px;border-radius:3px;font-weight:bold');

  const DEFAULT_PORT = 8899;
  const CANDIDATE_PORTS = [8899, 8898, 8897]; // 与 server.py 的端口顺延顺序一致
  const POLL_INTERVAL = 2000;     // 每 2 秒轮询命令
  const HEARTBEAT_INTERVAL = 3000; // 每 3 秒心跳
  const PROXY_REFRESH_INTERVAL = 30000; // 每 30 秒同步一次代理配置
  const FORWARD_FLAG = 'rousi_forward=1';

  let port = DEFAULT_PORT;
  let busy = false;
  let proxyCfg = { enabled: false, url: '', bypassLocal: true };

  // ---- 本机 / 局域网地址始终直连，绝不经代理 ----
  function isLocalHost(url) {
    try {
      const host = (new URL(url, location.href).hostname || '').toLowerCase();
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0') return true;
      const parts = host.split('.');
      if (parts.length === 4 && parts.every(function (p) { return /^\d+$/.test(p); })) {
        const a = parseInt(parts[0], 10), b = parseInt(parts[1], 10);
        if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || a === 127) return true;
      }
    } catch (e) { return true; }
    return false;
  }

  // ---- 统一请求封装：127.0.0.1 直连；外部站点按代理配置可选走代理 ----
  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest === 'undefined') {
        reject(new Error('当前环境不支持 GM_xmlhttpRequest，请用 Tampermonkey 安装'));
        return;
      }
      const finalOpts = Object.assign({
        timeout: 5000,
        onload: function (r) { resolve(r); },
        onerror: function (e) { reject(new Error('网络请求失败：' + (e && e.error || '未知'))); },
        ontimeout: function () { reject(new Error('请求超时')); }
      }, opts);
      // 127.0.0.1 / localhost / 局域网始终直连，不传 proxy
      if (isLocalHost(finalOpts.url)) {
        delete finalOpts.proxy;
      } else if (proxyCfg.enabled && proxyCfg.url) {
        finalOpts.proxy = proxyCfg.url;
      }
      GM_xmlhttpRequest(finalOpts);
    });
  }

  // ---- 从本地服务读取代理配置（本地调用，必然直连） ----
  async function refreshProxyCfg() {
    try {
      const r = await gmRequest({ method: 'GET', url: localUrl('/api/proxy') });
      if (r.status === 200) {
        const p = JSON.parse(r.responseText || '{}');
        proxyCfg = {
          enabled: !!p.enabled,
          url: String(p.url || ''),
          bypassLocal: p.bypassLocal !== false
        };
      }
    } catch (e) { /* 本地服务未启动时保留默认直连 */ }
  }

  function localUrl(path, p) {
    return 'http://127.0.0.1:' + (p || port) + path;
  }

  // ---- 端口探测：本地面板页面端口 → 上次缓存端口 → 8899/8898/8897 顺延探测 ----
  function pagePort() {
    try {
      const h = location.hostname.toLowerCase();
      if ((h === '127.0.0.1' || h === 'localhost') && /^\d+$/.test(location.port)) {
        return parseInt(location.port, 10);
      }
    } catch (e) { /* 忽略 */ }
    return 0;
  }

  async function probePort(p) {
    try {
      const r = await gmRequest({ method: 'GET', url: 'http://127.0.0.1:' + p + '/api/status', timeout: 1500 });
      if (r.status === 200) {
        const j = JSON.parse(r.responseText || '{}');
        return !!j && Number(j.port) === Number(p);
      }
    } catch (e) { /* 该端口无服务 */ }
    return false;
  }

  async function detectPort() {
    const cands = [];
    const add = function (p) { if (p && cands.indexOf(p) < 0) cands.push(p); };
    add(pagePort());
    add(Number(GM_getValue('port', 0)) || 0);
    CANDIDATE_PORTS.forEach(add);
    for (let i = 0; i < cands.length; i++) {
      if (await probePort(cands[i])) {
        port = cands[i];
        GM_setValue('port', port);
        return true;
      }
    }
    return false;
  }

  // ---- 结果回传 ----
  async function sendResult(cmd, ok, data, error) {
    try {
      await gmRequest({
        method: 'POST',
        url: localUrl('/api/bridge/result'),
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ cmd: cmd, ok: !!ok, data: data || null, error: error || '' })
      });
    } catch (e) { console.warn('[肉丝桥] 回传结果失败', e); }
  }

  let bridgeUp = false;
  function markUp(up) {
    if (up && !bridgeUp) console.info('[肉丝桥] 已连接本地服务 http://127.0.0.1:' + port);
    if (!up && bridgeUp) console.warn('[肉丝桥] 与本地服务断开，正在自动重连…');
    bridgeUp = up;
  }

  // 上报当前浏览器页上下文：是否在源站详情页、新桥抓取器是否已就绪
  function pageContext() {
    const ctx = { pageKind: 'other', kernelReady: false };
    try {
      const h = location.hostname || '';
      if (h.indexOf('rousi.pro') >= 0) {
        ctx.pageKind = location.pathname.indexOf('upload') >= 0 ? 'upload' : 'rousi';
        ctx.kernelReady = !!(document.querySelector('#torrent-title') && document.querySelector('#torrent-title').value);
      } else if (h.indexOf('127.0.0.1') === 0 || h === 'localhost') {
        ctx.pageKind = 'console';
      } else {
        const hasTitle = !!(document.querySelector('#top') || document.querySelector('h1'));
        const hasDescr = !!document.querySelector('#kdescr, #kdescription, .torrent-description, .codemain, .nexus-media-info-raw');
        if (hasTitle && hasDescr) {
          ctx.pageKind = 'detail';
          ctx.kernelReady = true;
          ctx.detailTitle = (document.querySelector('#top, h1') || {}).textContent || '';
        }
      }
    } catch (e) {}
    return ctx;
  }

  async function heartbeat() {
    try {
      const r = await gmRequest({ method: 'POST', url: localUrl('/api/bridge/heartbeat'),
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(Object.assign({ version: BRIDGE_VER }, pageContext())), timeout: 3000 });
      if (r.status === 200) { markUp(true); return true; }
    } catch (e) { /* 本地服务未启动时静默 */ }
    markUp(false);
    return false;
  }

  async function tickHeartbeat() {
    if (await heartbeat()) return;
    // 心跳失败：可能是本地服务刚重启或端口顺延，重新探测后再试一次
    if (await detectPort()) await heartbeat();
  }

  // ---- 检测是否已安装「1-肉丝专用转种脚本.user.js」填表内核 ----
  function hasKernel() {
    // 内核通常会在 window 暴露标记；若未暴露，仍可通过 URL hash 协同
    return !!(window.__rousiSeedScript || window.__ROUSI_KERNEL__ ||
              document.querySelector('script[src*="rousi"], script[data-rousi-kernel]'));
  }

  // ---- 与「1-肉丝专用转种脚本.user.js」dictToString / stringToDict 完全一致的编码 ----
  // 内核用 key#linkstr#value#linkstr#... 拼串后 btoa(encodeURIComponent(str))，
  // 落地页再按 #separator# 拆出并 stringToDict 解码填表。JSON 格式内核无法识别，表单会全空。
  function kernelDictToString(dict) {
    const link = '#linkstr#';
    let s = '';
    Object.keys(dict || {}).forEach(function (k) {
      const v = dict[k] == null ? '' : String(dict[k]);
      s += k + link + v + link;
    });
    if (s.length >= link.length) s = s.slice(0, s.length - link.length);
    try { return btoa(encodeURIComponent(s)); } catch (e) { return ''; }
  }

  function guessType(title) {
    if (/S\d{1,2}[ ._-]?E\d{1,2}|S\d{2}\b|\bE\d{2}\b|\.S\d{2}\./i.test(title || '')) return '剧集';
    return '电影';
  }

  // 清除源站标题尾巴：NexusPHP 各站把促销/时效/审核信息拼在片名后面，格式五花八门
  // （[50%]/[免费]/[2x]、剩余时间: 1天4时、剩余时间: 22时32分钟 (未审)、限时折扣…），
  // 逐个匹配永远追不完。改用「一刀切」：命中任一运营尾巴标记，从该处直接砍到行尾。
  const TITLE_TAIL_RE = /剩余时间|倒计时|剩余\s*[:：]|仅剩|未审|审核中|待审|限时|折扣|促销|特惠|免费下载|免费|补种|补档|抢先|首发|独家|VIP/;
  function cleanTitle(s) {
    let t = String(s || '').replace(/^»\s*/, '');
    // 1) 方括号促销/进度标记（[免费] [50%] [2x] [限时] [VIP] [独家] …），任意位置
    t = t.replace(/\[[^\]]*(?:免费|Free|\d+\s*%|[23]x|限时|折扣|VIP|独家|首发|未审|审核|促销|特惠)[^\]]*\]/gi, '');
    // 2) 运营尾巴一刀切：从首个标记起整段砍到末尾，免疫后面任何数字/括号/中文写法
    const pos = t.search(TITLE_TAIL_RE);
    if (pos > 0) t = t.slice(0, pos);
    // 3) 兜底：结尾的状态词括号 (未审)/(免费) 及一刀切后残留的孤立左括号（不误伤 (2024) 等正常括号）
    t = t.replace(/\s*[（(]\s*(?:未审|审核中|待审|免费|限时|折扣)[）)]?\s*$/gi, '')
         .replace(/\s*[（(]\s*$/, '');
    return t.replace(/\s{2,}/g, ' ').replace(/[\s\-_.]+$/g, '').trim();
  }

  // 从 qB 种子名里提取中文片名：取第一段连续 2 个以上汉字，剔除常见技术/字幕/发布词
  // 例：「大内密探之零零性性 Yu Pu Tsuen III 1996 BluRay ...」→「大内密探之零零性性」
  function chineseTitleFromQb(qbTitle) {
    const segs = String(qbTitle || '').match(/[\u4e00-\u9fa5]{2,}/g);
    if (!segs) return '';
    const noise = /^(?:免费|限时|独家|首发|抢先|中字|双语|国语|粤语|国配|内封|外挂|字幕|原盘|破解|蓝光|高清|完整版|收藏版|未删减|福利|公告|测试|纪录片|电影|电视剧|剧集|动漫|综艺|音乐|中英|简繁|压制|发布组)[\s·:：]*$/;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i].trim();
      if (seg.length >= 2 && !noise.test(seg)) return seg;
    }
    return '';
  }

  // 副标题（rousi.pro 必填）统一取值口径，供 scrapeDetailPage / deriveFields 共用：
  // 页面独立副标题 → 简介 ◎片名/◎译名（带中文优先）→ qB 种子名中文片名 → 英文标题 → 未命名
  function deriveSmallDescr(raw) {
    const r = raw || {};
    const title = cleanTitle(r.name || '');
    const descr = String(r.descr || '');
    const direct = String(r.small_descr || '').trim();
    if (direct) return direct;
    const yiming = (descr.match(/译[\s\u3000]{0,5}名[\s\u3000]*[:：]?([^\r\n]+)/) || [])[1];
    const pianming = (descr.match(/片[\s\u3000]{0,5}名[\s\u3000]*[:：]?([^\r\n]+)/) || [])[1];
    let sub = (pianming || yiming || '').trim();
    if (pianming && yiming && !/[\u4e00-\u9fa5]/.test(sub)) sub = yiming.trim();
    if (sub) return sub;
    const cn = chineseTitleFromQb(r.qbTitle || '');
    if (cn) return cn;
    if (title) return title;
    return '未命名';
  }

  // ---- 从标题/简介推断肉丝表单字段（与内核 RouSi 填表分支口径完全一致） ----
  function deriveFields(raw) {
    const title = cleanTitle(raw.name || '');
    const descr = String(raw.descr || '');
    const out = Object.assign({}, raw, { name: title });
    out.qbTitle = String(raw.qbTitle || '');
    out.type = raw.type || guessType(title);
    // 肉丝分类下拉：剧集→电视剧，电影→电影
    out.categoryLabel = ({ '剧集': '电视剧', '电影': '电影', '动漫': '动漫', '综艺': '综艺', '音乐': '音乐', '纪录': '纪录片' })[out.type] || '其他';
    // 清晰度（内核口径：4K / 2160p / 1080p / 1080i / 720p / SD）
    const mStd = title.toLowerCase().match(/2160p|1080i|1080p|720p|480p|576p|4k/);
    out.standardLabel = mStd ? (mStd[0] === '4k' || mStd[0] === '2160p' ? '4K / 2160p'
      : (mStd[0] === '480p' || mStd[0] === '576p' ? 'SD' : mStd[0])) : '其他';
    // 来源：肉丝把「来源+发布类型」合并成一个组下拉(#torrent-facet-source)
    // 来源只有 Blu-ray / UHD Blu-ray / Web / DVD / 其它；发布类型单独一组
    const medium = [], release = [];
    if (/UHD|2160p/i.test(title)) { medium.push('UHD Blu-ray'); release.push('Remux', 'Full Disc', 'Encode'); }
    else if (/Blu[- ]?ray|BDMV|Remux/i.test(title)) { medium.push('Blu-ray'); release.push('Remux', 'Full Disc', 'Encode'); }
    else if (/WEB[- ]?DL|WEBRip/i.test(title)) { medium.push('Web'); release.push('WEB-DL', 'WEBRip', 'Encode'); }
    else if (/HDTV/i.test(title)) { release.push('HDTV'); }
    else if (/DVD/i.test(title)) { medium.push('DVD'); release.push('DVDRip'); }
    if (/Remux/i.test(title)) release.unshift('Remux');
    else if (/BDMV|ISO|原盘/i.test(title)) release.unshift('Full Disc');
    else if (/WEB[- ]?DL/i.test(title)) release.unshift('WEB-DL');
    else if (/x264|x265|h\.?264|h\.?265|AVC|HEVC/i.test(title)) release.unshift('Encode');
    const srcSeen = {};
    out.sourceCandidates = medium.concat(release, ['其它']).filter(function (v) {
      if (srcSeen[v]) return false; srcSeen[v] = 1; return true;
    });
    // 地区：先按简介 ◎地区/国家/产地（内核口径：取标签后首个字段，允许无冒号），再退回副标题/标题粗判
    let region = '';
    const mReg = descr.match(/◎?\s*(?:地[\s\u3000]{0,10}区|国[\s\u3000]{0,10}家|产[\s\u3000]{0,10}地|產[\s\u3000]{0,10}地)([^\r\n]+)/);
    if (mReg) region = mReg[1].replace(/^[\s\u3000：:]+/, '').split('/')[0].trim();
    if (!region) {
      const rt = String(out.small_descr || '') + ' ' + title;
      if (/日本|JPN/i.test(rt)) region = '日本';
      else if (/韩国|KOR/i.test(rt)) region = '韩国';
      else if (/香港|HK/i.test(rt)) region = '香港';
      else if (/台湾|TWN/i.test(rt)) region = '台湾';
      else if (/大陆|国漫|华语|CHN/i.test(rt)) region = '大陆';
    }
    out.regionLabel = ({ '香港': '香港', '中国香港': '香港', '台湾': '台湾', '中国台湾': '台湾',
      '日本': '日本', '韩国': '韩国', '印度': '印度', '大陆': '大陆', '中国大陆': '大陆' })[region] || (region || '其他');
    // 类型标签：从简介 ◎类别 提取
    const mGenre = descr.match(/◎\s*类\s*别[\s：:]*([^\r\n]+)/);
    out.genres = mGenre ? mGenre[1].trim().split(/[\s,，、\/]+/).filter(Boolean) : [];
    // 副标题（肉丝必填）：页面副标题 → 简介 ◎片名/◎译名（带中文优先）→ qB 中文片名 → 标题 → 未命名
    // 确保 #torrent-subtitle 永不为空；qbTitle 是 HDHome 等站最可靠的中文副标题来源
    out.small_descr = deriveSmallDescr(out);
    return out;
  }

  // ---- 肉丝新版 upload 页自填（React 受控组件，选择器与内核 RouSi 分支一致） ----
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  async function waitFor(find, timeout) {
    const deadline = Date.now() + (timeout || 15000);
    while (Date.now() < deadline) {
      const v = find();
      if (v) return v;
      await sleep(120);
    }
    return null;
  }
  function reactSetValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, String(value));
    else el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function fillTextSel(selector, value) {
    if (value == null || value === '') return false;
    const el = await waitFor(function () { return document.querySelector(selector); }, 12000);
    if (!el) { console.warn('[肉丝桥] 找不到文本框', selector); return false; }
    reactSetValue(el, value);
    await sleep(0);
    // 回读校验：React 受控组件有时吞掉第一次赋值，未生效则再补一次
    if (String(el.value || '').trim() !== String(value).trim()) {
      reactSetValue(el, value);
      await sleep(60);
    }
    return true;
  }
  // 判断元素是否真正可见（对齐 jQuery :visible：display/visibility 非隐藏且有实际宽高）
  function isVisible(el) {
    if (!el) return false;
    const st = window.getComputedStyle && window.getComputedStyle(el);
    if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0)) return false;
    const r = el.getBoundingClientRect && el.getBoundingClientRect();
    if (r && (r.width <= 0 || r.height <= 0)) return false;
    return true;
  }
  // 与内核 RousiForm.selectDropdownAny 完全一致：清理 Base UI 残留浮层 + staleIds 过滤 + :visible 可见选项 + 选中后回读校验
  async function selectDropdownAny(selector, candidates) {
    const trigger = await waitFor(function () { return document.querySelector(selector); }, 12000);
    if (!trigger) return false;
    const vals = (candidates || []).filter(function (v) { return v != null && String(v).trim() !== ''; });
    if (!vals.length) return false;
    const current = ((trigger.querySelector('[data-slot="select-value"]') || {}).textContent || '').trim();
    if (vals.indexOf(current) >= 0) return true;
    // 关键：先关掉上一次下拉残留的浮层（Base UI 关闭后浮层节点仍留在 DOM，
    // 不清理的话探测到的是上一个下拉的选项列表，导致分辨率/来源匹配错乱）
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.body.click();
      await sleep(200);
    } catch (e) {}
    const staleIds = Array.prototype.map.call(document.querySelectorAll('[role="listbox"]'), function (e) { return e.id; }).filter(Boolean);
    const detect = function () {
      const ac = trigger.getAttribute('aria-controls') || '';
      if (ac) {
        const lb = document.getElementById(ac);
        const opts = lb ? Array.prototype.filter.call(lb.querySelectorAll('[role="option"]'), isVisible) : null;
        if (opts && opts.length) return opts;
      }
      const fresh = Array.prototype.filter.call(document.querySelectorAll('[role="listbox"]'), function (e) {
        return staleIds.indexOf(e.id) < 0 && isVisible(e);
      });
      for (let i = 0; i < fresh.length; i++) {
        const opts = Array.prototype.filter.call(fresh[i].querySelectorAll('[role="option"]'), isVisible);
        if (opts.length) return opts;
      }
      // 兜底：只取「可见」listbox 里的「可见」选项，绝不能把隐藏残留浮层算进来
      const vis = Array.prototype.filter.call(document.querySelectorAll('[role="listbox"]:not([hidden]) [role="option"]'), isVisible);
      return vis.length ? vis : null;
    };
    let opts = null;
    for (let attempt = 1; attempt <= 3 && !opts; attempt++) {
      trigger.click();
      try { opts = await waitFor(detect, 4000); } catch (e) { /* 重试 */ }
    }
    if (!opts) { console.warn('[肉丝桥] 下拉选项未出现', selector); return false; }
    const list = Array.prototype.slice.call(opts);
    let chosen = null;
    for (let i = 0; i < vals.length && !chosen; i++) {
      const q = String(vals[i]).trim().toLowerCase();
      chosen = list.filter(function (o) { return (o.textContent || '').trim().toLowerCase() === q; })[0] || null;
    }
    for (let i = 0; i < vals.length && !chosen; i++) {
      const q = String(vals[i]).trim().toLowerCase();
      chosen = list.filter(function (o) {
        const t = (o.textContent || '').trim().toLowerCase();
        return t.indexOf(q) >= 0 || q.indexOf(t) >= 0;
      })[0] || null;
    }
    if (!chosen) {
      console.warn('[肉丝桥] 下拉无匹配项', selector, '候选:', vals.join('/'), '可用:', list.map(function (o) { return (o.textContent || '').trim(); }).join('/'));
      try { trigger.click(); } catch (e) {}
      return false;
    }
    const chosenText = (chosen.textContent || '').trim();
    chosen.click();
    // 选中后回读校验
    const ok = await waitFor(function () {
      const v = ((trigger.querySelector('[data-slot="select-value"]') || {}).textContent || '').trim();
      return v === chosenText ? true : null;
    }, 3000);
    return !!ok;
  }
  // 类型标签按钮组（aria-pressed）：按内核 selectPressed 口径
  async function selectPressed(selector, genres) {
    const box = await waitFor(function () { return document.querySelector(selector); }, 6000);
    if (!box || !(genres || []).length) return [];
    const done = [];
    const btns = Array.prototype.slice.call(box.querySelectorAll('button'));
    for (let i = 0; i < genres.length; i++) {
      const g = String(genres[i]).trim();
      const btn = btns.filter(function (b) { return (b.textContent || '').trim() === g; })[0];
      if (btn && btn.getAttribute('aria-pressed') !== 'true') {
        try { btn.click(); done.push(g); await sleep(0); } catch (e) {}
      }
    }
    return done;
  }
  function bbcodeToMarkdown(text) {
    return String(text == null ? '' : text)
      .replace(/\[img\]([\s\S]*?)\[\/img\]/gi, '![]($1)')
      .replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, '[$2]($1)')
      .replace(/\[url\]([\s\S]*?)\[\/url\]/gi, '<$1>')
      .replace(/\[b\]([\s\S]*?)\[\/b\]/gi, '**$1**')
      .replace(/\[i\]([\s\S]*?)\[\/i\]/gi, '*$1*')
      .replace(/\[\/?color(?:=[^\]]+)?\]/gi, '')
      .replace(/\[quote\]([\s\S]*?)\[\/quote\]/gi, function (_, c) { return '\n' + String(c).trim().split(/\r?\n/).map(function (l) { return '> ' + l; }).join('\n') + '\n'; })
      .trim();
  }
  // MediaInfo 正文特征：命中 >=2 个才判定为 MediaInfo 块，避免误删正常简介里的零散词
  function looksLikeMediaInfo(s) {
    const text = String(s || '');
    const hits = (text.match(/Unique\s*ID|Complete\s*name|Overall\s*bit\s*rate|Format\s*version|Format\s*profile|Writing\s*library|Encoded\s*date|Codec\s*ID|File\s*size|Channel\s*layout|Sampling\s*rate|Frame\s*rate|General\b/gi) || []).length;
    return hits >= 2 || bdFeatureCount(text) >= 2;
  }
  // BDInfo 点对齐键值对特征（猫站/人人/PTerWEB 等把 BDInfo 贴在简介末尾）
  function bdFeatureCount(s) {
    return (String(s || '').match(/RELEASE\.(?:DATE|SIZE|FORMAT)|OVERALL\.BITRATE|VIDEO\.CODEC|AUDIO\.CODEC|UPLOADER\s*\.{2,}|DURATION\s*\.{2,}|RESOLUTION\s*\.{2,}|Container\s*:/gi) || []).length;
  }
  // BDInfo 键值对行 / 参数行（点对齐或标准冒号对齐）
  function isBdInfoLine(ln) {
    return /^[ \t]*(?:>\s*)?(?:[A-Za-z][A-Za-z0-9_. ]{0,40}\.{2,}\s*:?\s*\S|(?:Container|Duration|Size|Resolution|Aspect\s*ratio|Color|Frame\s*rate|Bit\s*rate|UPLOADER)\s*:|\S+\.(?:mp4|mkv|m2ts|iso)\b)/i.test(ln);
  }
  // 从简介文本中剔除混进来的 BDInfo 段（BDInfo 已单独填入 #torrent-media-info）
  function stripBdInfoFromDescr(text) {
    const lines = String(text == null ? '' : text).split(/\r?\n/);
    const startRe = /(?:RELEASE\.(?:DATE|SIZE|FORMAT)|OVERALL\.BITRATE|VIDEO\.CODEC|AUDIO\.CODEC|DURATION\s*\.{2,}|RESOLUTION\s*\.{2,})/i;
    const hardStopRe = /^[ \t]*(?:\[img\]|!\[|◎|截图|海报|剧照|Screenshots?\b|\[url)/i;
    const out = [];
    let i = 0;
    while (i < lines.length) {
      // 整行挤了多个点对齐 BDInfo 键值（含 >=2 特征）→ 直接丢弃该行
      if (/\.{2,}/.test(lines[i]) && bdFeatureCount(lines[i]) >= 2) { i++; continue; }
      if (startRe.test(lines[i])) {
        const buf = [];
        let j = i;
        while (j < lines.length && !hardStopRe.test(lines[j])) {
          const ln = lines[j];
          if (!ln.trim()) {
            let next = j + 1;
            while (next < lines.length && !lines[next].trim()) next++;
            if (next < lines.length && (isBdInfoLine(lines[next]) || startRe.test(lines[next]))) { buf.push(ln); j++; continue; }
            break;
          }
          if (isBdInfoLine(ln) || startRe.test(ln)) { buf.push(ln); j++; continue; }
          break;
        }
        if (looksLikeMediaInfo(buf.join('\n'))) { i = j; continue; }
      }
      out.push(lines[i]);
      i++;
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // MediaInfo 的键值对行 / 段落标题行（用于逐行吞掉整段，允许中间空行与 > 引用前缀）
  function isMediaInfoLine(ln) {
    return /^[ \t]*(?:>\s*)?(?:[A-Za-z\u4e00-\u9fa5][^:\n]{0,45}\s*:\s*\S|(?:General|Video|Audio|Text|Menu|通用|视频|音频)\s*$)/i.test(ln);
  }
  // 从简介文本中剔除重复粘贴的 MediaInfo（MediaInfo 已单独填入 #torrent-media-info）
  function stripMediaInfoFromDescr(text) {
    let s = String(text == null ? '' : text);
    // 1) [quote]...[/quote] 整块（BBCode 或已转 markdown 前的形态）
    s = s.replace(/\[quote\]([\s\S]*?)\[\/quote\]/gi, function (full, inner) {
      return looksLikeMediaInfo(inner) ? '\n' : full;
    });
    // 2) markdown 引用块（> 开头的连续行）
    s = s.replace(/(?:^[ \t]*>[ \t]?.*(?:\r?\n|$))+/gm, function (full) {
      return looksLikeMediaInfo(full) ? '\n' : full;
    });
    // 3) 裸 MediaInfo 段（含空行分隔、键值对对齐）：从 General/Unique ID/Complete name 行起，
    //    逐行吞掉连续的键值对/空行，直到遇到正常内容（[img]、◎、中文简介句等）为止。
    const lines = s.split(/\r?\n/);
    const startRe = /^[ \t]*(?:>\s*)?(?:General\b|通用\b|Unique\s*ID\b|唯一\s*ID\b|Complete\s*name\b|完整\s*名称\b)/i;
    const hardStopRe = /^[ \t]*(?:\[img\]|!\[|◎|截图|海报|剧照|Screenshots?\b|\[url)/i;
    const out = [];
    let i = 0;
    while (i < lines.length) {
      if (startRe.test(lines[i])) {
        const buf = [];
        let j = i;
        while (j < lines.length && !hardStopRe.test(lines[j])) {
          const ln = lines[j];
          if (!ln.trim()) {
            // 空行：仅当后面还有 MediaInfo 行才继续吞，否则作为段落结束
            let next = j + 1;
            while (next < lines.length && !lines[next].trim()) next++;
            if (next < lines.length && (isMediaInfoLine(lines[next]) || startRe.test(lines[next]))) {
              buf.push(ln); j++; continue;
            }
            break;
          }
          if (isMediaInfoLine(ln) || startRe.test(ln)) {
            buf.push(ln); j++; continue;
          }
          break;
        }
        if (looksLikeMediaInfo(buf.join('\n'))) {
          i = j;            // 丢弃整段 MediaInfo
          continue;
        }
      }
      out.push(lines[i]);
      i++;
    }
    s = out.join('\n');
    // 清理 rousi 渲染 [quote] 后可能落下的孤立「引用」提示词
    s = s.replace(/^[ \t]*引用[ \t]*$/gm, '');
    return s.replace(/\n{3,}/g, '\n\n').trim();
  }
  // 从任意文本里剔除 [img]...[/img] 与 markdown ![](...) 截图（MediaInfo 框绝不含截图）
  function stripImgLines(text) {
    return String(text == null ? '' : text)
      .replace(/\[img\][\s\S]*?\[\/img\]/gi, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[\/?quote\]/gi, '')
      .split(/\r?\n/)
      .filter(function (ln) { return ln.trim(); })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  // 简介框只放文字简介：剔除 [img]、markdown ![](...)、裸图片链接行（截图由独立截图框上传）
  function stripImagesFromDescr(text) {
    return String(text == null ? '' : text)
      .replace(/\[img\][\s\S]*?\[\/img\]/gi, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .split(/\r?\n/)
      .filter(function (ln) {
        const t = ln.trim();
        return t && !/^https?:\/\/[^\s]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[^\s]*)?$/i.test(t);
      })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  // MediaInfo 框只留纯媒体信息：剔除源站折叠按钮/上传者署名/拼接导航，保留标准段落标题(General/Video…)
  // 关键：按钮词可能与段落标题粘在同一行（如「完整信息 +返回摘要 - General」），
  // 必须先剥 UI 词再判断，剥完剩纯段落标题就只留段落标题，避免残留「完整信息 +返回摘要 -」。
  function cleanMediaInfoUi(text) {
    const UI_G = /(?:完整\s*信息|返回\s*摘要|收起|展开|查看\s*完整|显示全部|显示\s*完整|复制\s*(?:信息|文本|内容)?)/g;
    const UI = /(?:完整\s*信息|返回\s*摘要|收起|展开|查看\s*完整|显示全部|显示\s*完整|复制\s*(?:信息|文本|内容)?)/;
    const SECT = '(?:General|Video|Audio|Text|Menu|Chapters|BDInfo|MediaInfo|Subtitles)';
    const STACK_RE = new RegExp('^(?:' + SECT + '){2,}$', 'i'); // 多个段落标题无分隔粘连：GeneralVideoAudioSubtitles
    return String(text == null ? '' : text)
      .split(/\r?\n/)
      .map(function (ln) {
        const raw = ln.trim();
        if (!raw) return '';
        // 上传者署名行（如「UPLOADER........... PTerWEB」）：非媒体信息，丢弃
        if (/^UPLOADER\s*\.{2,}/i.test(raw)) return '';
        // 多个段落标题粘连成一行（导航条 GeneralVideoAudioSubtitles）：丢弃
        if (STACK_RE.test(raw.replace(/\s+/g, ''))) return '';
        const hasUi = UI.test(raw);
        // 剥掉 UI 按钮词与 + - 分隔符，合并多余空格
        const stripped = raw.replace(UI_G, '')
                             .replace(/[+＋\-–—]/g, ' ')
                             .replace(/\s+/g, ' ')
                             .trim();
        if (!stripped) return '';                 // 纯 UI 按钮行 → 丢弃
        if (hasUi) return stripped;               // 按钮词+正文（如「完整信息 +返回摘要 - General」）→ 只留正文
        return raw;                               // 普通 MediaInfo 行 / 单独段落标题 → 原样保留
      })
      .filter(Boolean)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  // 幂等：标题已被填成与本次待填相同 → 说明本桥已填过，避免重复；不同则允许本桥覆盖填入
  function alreadyFilledSame(raw) {
    const title = String((document.querySelector('#torrent-title') || {}).value || '').trim();
    const want = String((raw || {}).name || '').trim();
    return !!(title && want && title === want);
  }

  async function fillUploadPage(raw, opts) {
    opts = opts || {};
    // 等 React 表单真正渲染出来再动手
    const ready = await waitFor(function () { return document.querySelector('#torrent-title'); }, 20000);
    if (!ready) {
      console.warn('[肉丝桥] 未等到 rousi.pro 发布表单(#torrent-title)，放弃自填');
      return false;
    }
    await sleep(300);
    if (!opts.force && alreadyFilledSame(raw)) {
      console.info('[肉丝桥] 本表单已由本桥填入相同标题，跳过重复填表');
      try { GM_deleteValue('rousi_pending_fill'); } catch (e) {}
      return 'already-filled';
    }
    const info = deriveFields(raw || {});
    const filled = [];
    const step = async function (label, fn) {
      try { if (await fn()) filled.push(label); }
      catch (e) { console.warn('[肉丝桥] 填表步骤失败(已跳过)', label, e); }
    };
    await step('标题', function () { return fillTextSel('#torrent-title', info.name); });
    await step('副标题', function () { return fillTextSel('#torrent-subtitle', info.small_descr); });
    await step('IMDb', function () { return fillTextSel('#torrent-imdb-id', info.url); });
    await step('豆瓣', function () { return fillTextSel('#torrent-douban-id', info.dburl); });
    await step('分类', function () { return selectDropdownAny('#torrent-category', [info.categoryLabel, info.type, '其他']); });
    await step('地区', function () { return selectDropdownAny('#torrent-facet-region', [info.regionLabel, info.regionLabel === '香港' ? '中国香港' : '', '其它', '其他']); });
    await step('清晰度', function () { return selectDropdownAny('#torrent-facet-resolution', [info.standardLabel, '其它', '其他']); });
    await step('来源', function () { return selectDropdownAny('#torrent-facet-source', info.sourceCandidates.concat(['其它'])); });
    if ((info.genres || []).length) {
      await step('类型标签', function () { return selectPressed('[aria-labelledby="torrent-facet-genre-label"]', info.genres); });
    }
    // 先从原始简介(BBCode)提取截图 URL：描述框随后会剔除图片，必须赶在清理之前拿图
    const seedShotUrls = info.descr ? extractScreenshotUrls(info.descr) : [];
    if (info.descr) {
      const cleanDescr = stripImagesFromDescr(stripBdInfoFromDescr(stripMediaInfoFromDescr(bbcodeToMarkdown(info.descr))));
      if (cleanDescr) await step('简介', function () { return fillTextSel('#torrent-description', cleanDescr); });
    }
    // MediaInfo：源站未抓到时从简介文本里按 General/通用/唯一ID 兜底提取（与内核口径一致）
    let mi = String(info.mediainfo || '');
    if (!mi && info.descr) {
      const dTxt = String(info.descr || '');
      const miIdx = dTxt.search(/General\b|通用|唯一 ?ID|Unique ?ID|完整 ?名称/i);
      if (miIdx > -1) {
        const rest = dTxt.slice(miIdx);
        const miEnd = rest.search(/(?:\[img\]|!\[)|\n\s*(?:截图|海报|Screenshots?|Trailer|预告|◎)/i);
        mi = (miEnd > -1 ? rest.slice(0, miEnd) : rest.slice(0, 6000)).trim();
      }
    }
    // MediaInfo 框只放纯媒体信息：剔除截图 [img] 行与源站 UI 按钮/段落标题
    mi = cleanMediaInfoUi(stripImgLines(mi));
    if (mi) await step('MediaInfo', function () { return fillTextSel('#torrent-media-info', mi); });
    // 自检：读回各关键字段实际值，明确哪些没填上
    const snap = formSnapshot();
    const missing = Object.keys(snap).filter(function (k) { return snap[k] === '' || snap[k] === 0 || snap[k] === '请选择'; });
    console.info('[肉丝桥] 落地页自填完成，已填：' + (filled.join('、') || '（无）'), '| 自检:', JSON.stringify(snap));
    showReviewPanel(filled, missing);
    // 种子文件：从本地 qB 导出该种 .torrent 并注入上传框
    setTimeout(function () { tryTorrentInject(raw); }, 600);
    // 截图独立上传框：用清理前提取的 URL 下载转 File 注入（不依赖已被清空的简介框）
    setTimeout(function () { tryScreenshotInject(seedShotUrls); }, 1500);
    return true;
  }
  function formSnapshot() {
    const val = function (sel) {
      const el = document.querySelector(sel);
      if (!el) return '';
      return String(el.value == null ? el.textContent : el.value).trim();
    };
    const dd = function (sel) {
      const el = document.querySelector(sel);
      return el ? ((el.querySelector('[data-slot="select-value"]') || {}).textContent || '').trim() : '';
    };
    return {
      '标题': val('#torrent-title'),
      '分类': dd('#torrent-category'),
      '清晰度': dd('#torrent-facet-resolution'),
      '来源': dd('#torrent-facet-source'),
      '简介': val('#torrent-description').length,
      'MediaInfo': val('#torrent-media-info').length
    };
  }

  // ---- 截图独立上传框注入（从内核精简移植：GM_xmlhttpRequest 抓图 → File → DataTransfer → React onChange） ----
  function gmFetchBlob(url) {
    return new Promise(function (resolve, reject) {
      try {
        GM_xmlhttpRequest({
          method: 'GET', url: url, responseType: 'blob', timeout: 20000, anonymous: true,
          onload: function (r) {
            if ((r.status >= 200 && r.status < 300) && r.response && r.response.size > 3000) resolve(r.response);
            else reject(new Error('HTTP ' + r.status));
          },
          onerror: function () { reject(new Error('网络错误')); },
          ontimeout: function () { reject(new Error('超时')); }
        });
      } catch (e) { reject(e); }
    });
  }
  async function urlToFile(url, idx) {
    const blob = await gmFetchBlob(url);
    let out = blob;
    if (blob.size > 1800 * 1024) {
      try {
        const bmp = await createImageBitmap(blob);
        const sc = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(bmp.width * sc));
        cv.height = Math.max(1, Math.round(bmp.height * sc));
        cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
        const c = await new Promise(function (res) { cv.toBlob(res, 'image/jpeg', 0.85); });
        if (bmp.close) bmp.close();
        if (c && c.size > 0) out = c;
      } catch (e) {}
    }
    return new File([out], 'screenshot-' + (idx + 1) + '.jpg', { type: (out.type && out.type.indexOf('image') === 0) ? out.type : 'image/jpeg' });
  }
  function extractScreenshotUrls(seedText) {
    const urls = [], seen = {};
    const push = function (u) {
      u = String(u || '').trim().replace(/&amp;/g, '&');
      if (u && /^https?:/i.test(u) && !seen[u] && !/thumb|avatar|icon|logo|spinner|emoji/i.test(u)) {
        seen[u] = 1; urls.push(u);
      }
    };
    const desc = document.querySelector('#torrent-description');
    const scan = function (text) {
      let m;
      const re1 = /\[img\]([^\[\]]+?)\[\/img\]/gi;
      while ((m = re1.exec(text))) push(m[1]);
      const re2 = /!\[[^\]]*\]\(([^)\s]+)[^)]*\)/gi;
      while ((m = re2.exec(text))) push(m[1]);
      const re3 = /https?:\/\/[^\s\[\]<>"'\\]+\.(?:jpg|jpeg|png|webp)(?:[\?#][^\s\[\]<>"']*)?/gi;
      while ((m = re3.exec(text))) push(m[0]);
    };
    if (seedText) scan(String(seedText));
    if (desc) {
      scan(desc.value || desc.textContent || '');
      let box = desc.parentElement;
      for (let k = 0; k < 4 && box; k++) {
        Array.prototype.forEach.call(box.querySelectorAll('[class*="preview"], [class*="markdown"], [contenteditable="true"]'), function (pv) {
          if (pv !== desc) Array.prototype.forEach.call(pv.querySelectorAll('img[src]'), function (im) { push(im.getAttribute('src') || im.src); });
        });
        box = box.parentElement;
      }
    }
    // 取图顺序：第一张（封面）+ 其余从最后一张往前按顺序取。
    // 猫站/人人等站首张是真截图封面、中间是组标/logo/「影片参数/更多截图」标志图、后部是影片资源截图；
    // 这样既保住第一张封面，又优先取到后部影片截图，避开中间干扰图。
    const ordered = urls.length > 2 ? [urls[0]].concat(urls.slice(1).reverse()) : urls.slice();
    console.info('[肉丝桥] 共发现 ' + urls.length + ' 张图片，取第一张+从末尾往前，共 ' + Math.min(6, ordered.length) + ' 张（优先影片资源截图）');
    return ordered.slice(0, 6);
  }
  function findScreenshotInput() {
    const inputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'))
      .filter(function (i) { return !/\.torrent/i.test(i.accept || '') && i.name !== 'torrent'; });
    if (inputs.length) return inputs[0];
    return null;
  }
  // 截图提醒统一话术：要求影片资源截图 + 醒目提醒检查描述内容
  const SHOT_REQ = '<br><span style="color:#6b7280">要求影片资源截图。</span>' +
    '<br><b style="color:#b91c1c;font-size:15px">⚠ 请检查描述内容是否正确，有多余部分请删除后再发布。</b>';
  // 截图结果优先写进核对面板的状态行，避免另弹小窗盖住面板；无面板时才弹提示
  function setShotStatus(title, body, isWarn) {
    const line = document.getElementById('__rousi_review_shot');
    if (line) {
      line.style.color = isWarn ? '#b91c1c' : '#15803d';
      line.innerHTML = '<b>' + title + '</b>：' + body;
      return;
    }
    showFillTip(title, body + SHOT_REQ, { ttl: isWarn ? 45000 : 20000 });
  }
  async function tryScreenshotInject(seedUrls) {
    const urls = (seedUrls && seedUrls.length) ? seedUrls : extractScreenshotUrls();
    const warnLess = function (n) {
      return n < 3
        ? '<br><b style="color:#b91c1c">⚠ 不足 3 张（当前 ' + n + ' 张），请手动补足。</b>'
        : '';
    };
    if (!urls.length) {
      console.info('[肉丝桥] 简介中未发现截图链接，跳过截图注入');
      setShotStatus('未找到截图', '请手动上传至少 3 张。', true);
      return 0;
    }
    const inp = findScreenshotInput();
    if (!inp) { console.warn('[肉丝桥] 未定位截图上传框 input'); return 0; }
    const files = [];
    for (let i = 0; i < urls.length; i++) {
      try { files.push(await urlToFile(urls[i], i)); }
      catch (e) { console.warn('[肉丝桥] 截图下载失败(跳过)', urls[i], e && e.message); }
    }
    if (!files.length) {
      setShotStatus('截图下载失败', '请手动上传至少 3 张。', true);
      return 0;
    }
    let done = 0;
    try {
      const dt = new DataTransfer();
      files.forEach(function (f) { try { dt.items.add(f); } catch (e) {} });
      try { inp.files = dt.files; } catch (e) { try { Object.defineProperty(inp, 'files', { value: dt.files, configurable: true }); } catch (e2) {} }
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      // 直调 React props.onChange（肉丝是 React 站，原生事件有时不接）
      const rk = Object.keys(inp).find(function (k) { return k.indexOf('__reactProps$') === 0; });
      const rp = rk ? inp[rk] : null;
      if (rp && typeof rp.onChange === 'function') {
        const fake = { target: inp, currentTarget: inp, preventDefault: function () {}, stopPropagation: function () {}, persist: function () {} };
        try { rp.onChange(fake); } catch (e) {}
      }
      done = files.length;
      console.info('[肉丝桥] 已注入截图 ' + done + ' 张' + (done < 3 ? '（少于 3 张，需手动补足）' : ''));
      setShotStatus(done < 3 ? '截图少于 3 张，请补足' : '已自动上传 ' + done + ' 张截图',
        '已上传 <b>' + done + '</b> 张到「截图」框。' + warnLess(done), done < 3);
    } catch (e) { console.warn('[肉丝桥] 截图注入失败', e); }
    return done;
  }

  // ---- 种子文件自动注入（从本地 qB 导出 .torrent → File → DataTransfer → React onChange） ----
  async function gmFetchBinary(url) {
    const r = await gmRequest({ method: 'GET', url: url, responseType: 'blob', timeout: 20000 });
    if (r.status !== 200) {
      let msg = '';
      try { msg = (JSON.parse(r.responseText || '{}') || {}).error || ''; } catch (e) {}
      throw new Error(msg || ('HTTP ' + r.status));
    }
    const blob = r.response;
    if (!(blob && blob.size > 40)) throw new Error('种子文件内容为空');
    // .torrent 是 bencode 字典，首字节必为 'd'(100)
    const head = await blob.slice(0, 1).arrayBuffer();
    if (new Uint8Array(head)[0] !== 100) throw new Error('返回内容不是 .torrent 文件');
    return blob;
  }
  function findTorrentInput() {
    const inputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
    const hit = inputs.filter(function (i) {
      return /\.torrent/i.test(String(i.accept || '')) || /torrent/i.test(String(i.name || ''));
    });
    if (hit.length) return hit[0];
    const shot = findScreenshotInput();
    const rest = inputs.filter(function (i) { return i !== shot; });
    return rest[0] || null;
  }
  function setTorrentStatus(title, body, isWarn) {
    const line = document.getElementById('__rousi_review_torrent');
    if (line) {
      line.style.color = isWarn ? '#b91c1c' : '#15803d';
      line.innerHTML = '<b>' + title + '</b>：' + body;
    }
  }
  async function tryTorrentInject(raw) {
    raw = raw || {};
    const hash = String(raw.torrentHash || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash)) {
      setTorrentStatus('种子文件', '未拿到 qB 种子标识，请手动上传 <b>.torrent</b>', true);
      return 0;
    }
    const qs = '?hash=' + encodeURIComponent(hash) + '&qbId=' + encodeURIComponent(raw.torrentQbId || '');
    let buf;
    try {
      buf = await gmFetchBinary(localUrl('/api/qb/export') + qs);
    } catch (e) {
      console.warn('[肉丝桥] 拉取 qB .torrent 失败', e);
      setTorrentStatus('种子文件', '自动载入失败（' + (e && e.message ? e.message : '网络错误') + '），请手动上传 .torrent', true);
      return 0;
    }
    const inp = findTorrentInput();
    if (!inp) {
      setTorrentStatus('种子文件', '未找到种子上传框，请手动上传 <b>.torrent</b>', true);
      return 0;
    }
    const base = String(raw.name || raw.qbTitle || 'torrent').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'torrent';
    const fname = base + '.torrent';
    try {
      const file = new File([buf], fname, { type: 'application/x-bittorrent' });
      const dt = new DataTransfer();
      dt.items.add(file);
      try { inp.files = dt.files; } catch (e) { try { Object.defineProperty(inp, 'files', { value: dt.files, configurable: true }); } catch (e2) {} }
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const rk = Object.keys(inp).find(function (k) { return k.indexOf('__reactProps$') === 0; });
      const rp = rk ? inp[rk] : null;
      if (rp && typeof rp.onChange === 'function') {
        const fake = { target: inp, currentTarget: inp, preventDefault: function () {}, stopPropagation: function () {}, persist: function () {} };
        try { rp.onChange(fake); } catch (e) {}
      }
      setTorrentStatus('种子文件', '已自动载入 <b>' + fname + '</b>（' + Math.round(buf.size / 1024) + ' KB），请核对后发布', false);
      console.info('[肉丝桥] 已自动注入种子文件 ' + fname);
      return 1;
    } catch (e) {
      console.warn('[肉丝桥] 种子文件注入失败', e);
      setTorrentStatus('种子文件', '注入失败，请手动上传 <b>.torrent</b>', true);
      return 0;
    }
  }

  function showFillTip(title, body, opts) {
    opts = opts || {};
    try {
      const old = document.getElementById('__rousi_bridge_tip');
      if (old && old.parentNode) old.remove();
      const tip = document.createElement('div');
      tip.id = '__rousi_bridge_tip';
      tip.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;background:#fff;border:2px solid #b91c1c;border-radius:8px;padding:14px 18px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:15px/1.7 sans-serif;color:#1f2937;max-width:420px';
      tip.innerHTML = '<b style="color:#b91c1c;font-size:17px">' + title + '</b><br>' + body +
        '<div style="text-align:right;margin-top:8px"><a href="#" class="__tip_close" style="color:#b91c1c;font-size:14px;text-decoration:none">关闭</a></div>';
      const closer = tip.querySelector('a.__tip_close');
      if (closer) closer.addEventListener('click', function (e) { e.preventDefault(); tip.remove(); });
      document.body.appendChild(tip);
      const ttl = opts.ttl == null ? 20000 : opts.ttl;
      if (ttl > 0) setTimeout(function () { if (tip.parentNode) tip.remove(); }, ttl);
    } catch (e) {}
  }

  // 可编辑核对面板：自动填表后在 rousi.pro 页面内就地核对并直接改 4 个关键字段，
  // 不额外跳转、不新开标签。任何漏网的尾巴/多余话术用户改完点「应用修改」即写回 React 表单，
  // 从此不再需要为每种新站写法更新桥脚本。
  function showReviewPanel(filled, missing) {
    try {
      const old = document.getElementById('__rousi_bridge_review');
      if (old && old.parentNode) old.remove();
      const panel = document.createElement('div');
      panel.id = '__rousi_bridge_review';
      panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;border:2px solid #b91c1c;border-radius:10px;padding:14px 16px;box-shadow:0 8px 30px rgba(0,0,0,.22);font:14px/1.6 sans-serif;color:#1f2937;width:440px;max-width:calc(100vw - 32px);max-height:82vh;overflow:auto';

      const head = document.createElement('div');
      head.innerHTML = '<b style="color:#b91c1c;font-size:16px">已自动填表 · 请核对后发布</b>' +
        '<div style="color:#6b7280;font-size:12px;margin:2px 0 8px">已填：' + (filled.join('、') || '无') +
        (missing.length ? ' ｜ <span style="color:#b45309">未填：' + missing.join('、') + '</span>' : '') + '</div>';
      panel.appendChild(head);

      const val = function (sel) {
        const el = document.querySelector(sel);
        return el ? String(el.value == null ? el.textContent : el.value) : '';
      };
      const fields = [
        { key: 'title', label: '标题', sel: '#torrent-title', multi: false },
        { key: 'subtitle', label: '副标题', sel: '#torrent-subtitle', multi: false },
        { key: 'descr', label: '描述（简介）', sel: '#torrent-description', multi: true },
        { key: 'mediainfo', label: 'MediaInfo / BDInfo', sel: '#torrent-media-info', multi: true }
      ];
      const inputs = {};
      fields.forEach(function (f) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'margin-bottom:8px';
        const lab = document.createElement('div');
        lab.style.cssText = 'font-weight:700;font-size:13px;margin-bottom:2px';
        lab.textContent = f.label;
        wrap.appendChild(lab);
        const inp = document.createElement(f.multi ? 'textarea' : 'input');
        if (f.multi) inp.rows = 5;
        inp.value = val(f.sel);
        inp.setAttribute('data-field', f.key);
        inp.style.cssText = 'width:100%;box-sizing:border-box;font:13px/1.5 sans-serif;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;resize:vertical';
        wrap.appendChild(inp);
        panel.appendChild(wrap);
        inputs[f.key] = { el: inp, sel: f.sel };
      });

      const torrentLine = document.createElement('div');
      torrentLine.id = '__rousi_review_torrent';
      torrentLine.style.cssText = 'font-size:13px;color:#6b7280;margin:4px 0';
      torrentLine.textContent = '种子文件：载入中…';
      panel.appendChild(torrentLine);

      const shotLine = document.createElement('div');
      shotLine.id = '__rousi_review_shot';
      shotLine.style.cssText = 'font-size:13px;color:#6b7280;margin:4px 0';
      shotLine.textContent = '截图上传中…';
      panel.appendChild(shotLine);

      const tip = document.createElement('div');
      tip.style.cssText = 'color:#b91c1c;font-weight:700;font-size:15px;margin:8px 0';
      tip.textContent = '⚠ 请检查描述内容是否正确，有多余部分请直接删掉后点「应用修改」；要求影片资源截图。';
      panel.appendChild(tip);

      const bar = document.createElement('div');
      bar.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;align-items:center';
      const status = document.createElement('span');
      status.style.cssText = 'color:#15803d;font-weight:700;font-size:13px';
      const applyBtn = document.createElement('button');
      applyBtn.textContent = '应用修改';
      applyBtn.style.cssText = 'background:#b91c1c;color:#fff;border:none;border-radius:6px;padding:7px 14px;font:bold 14px sans-serif;cursor:pointer';
      const closeBtn = document.createElement('button');
      closeBtn.textContent = '关闭';
      closeBtn.style.cssText = 'background:#fff;color:#6b7280;border:1px solid #d1d5db;border-radius:6px;padding:7px 12px;font:13px sans-serif;cursor:pointer';
      applyBtn.addEventListener('click', function () {
        Object.keys(inputs).forEach(function (k) {
          const it = inputs[k];
          const target = document.querySelector(it.sel);
          if (target && String(target.value || '') !== String(it.el.value || '')) reactSetValue(target, it.el.value);
        });
        status.textContent = '✓ 已应用到表单';
        setTimeout(function () { status.textContent = ''; }, 2500);
      });
      closeBtn.addEventListener('click', function () { if (panel.parentNode) panel.remove(); });
      bar.appendChild(status);
      bar.appendChild(applyBtn);
      bar.appendChild(closeBtn);
      panel.appendChild(bar);

      document.body.appendChild(panel);
      return panel;
    } catch (e) { console.warn('[肉丝桥] 核对面板渲染失败', e); return null; }
  }
  // 生成「点此打开」按钮 HTML：真实用户点击，不会被浏览器弹窗拦截
  function openLinkBtn(url, label) {
    return '<a href="' + url + '" target="_blank" rel="noopener" style="display:inline-block;margin-top:8px;padding:7px 12px;background:#b91c1c;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold">' + label + '</a>';
  }
  // 落地页常驻轻量轮询待填数据（桥自有 GM，跨标签共享，不受 SPA 吞 hash 影响）
  // 页面存活期间持续每 400ms 检查一次：用户连转多个种子复用同一 rousi.pro/upload 标签时，
  // 每次新写入的 rousi_pending_fill（新 ts）都会被自动消费填表，无需关标签或刷新。
  // 只消费一次同一 ts，且只消费 10 分钟内的数据，避免重复填表或误填旧标题。
  let consumedPendingTs = 0;
  let autoFillLoopStarted = false;
  async function tryAutofillOnUploadPage() {
    if (location.hostname.indexOf('rousi.pro') < 0 || location.pathname.indexOf('upload') < 0) return;
    if (autoFillLoopStarted) return;
    autoFillLoopStarted = true;
    console.info('[肉丝桥] v' + BRIDGE_VER + ' 落地页常驻填表监听已启动');
    while (true) {
      let pending = null;
      try { pending = GM_getValue('rousi_pending_fill'); } catch (e) {}
      if (pending) {
        try {
          const obj = JSON.parse(pending);
          // 只消费 10 分钟内的待填数据，避免下次误填旧标题
          if (!obj || !obj.ts || Date.now() - obj.ts > 600000) {
            try { GM_deleteValue('rousi_pending_fill'); } catch (e2) {}
          } else if (obj.ts !== consumedPendingTs) {
            consumedPendingTs = obj.ts;
            try { GM_deleteValue('rousi_pending_fill'); } catch (e3) {}
            console.info('[肉丝桥] 检测到待填数据，开始自填 rousi.pro 发布表单');
            await fillUploadPage(obj.data);
          }
        } catch (e) { console.warn('[肉丝桥] 待填数据解析失败', e); }
      }
      await sleep(400);
    }
  }

  /* ============================================================
     新桥自行抓取（不依赖旧「Rs 转种」浮球 / 旧内核）
     覆盖常见 NexusPHP 站（HDHome / 家园 / 织梦 ZMPT / FRDS / Audiences 等）
     的通用详情页结构：#top 标题、#kdescr 简介、.codemain / .nexus-media-info-raw
     MediaInfo、简介内 [img] 截图、#kimdb/#kdouban 链接。
     ============================================================ */
  function txt(el) { return el ? String(el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim() : ''; }
  function firstText(sels, root) {
    for (let i = 0; i < sels.length; i++) {
      const el = (root || document).querySelector(sels[i]);
      const v = txt(el);
      if (v) return v;
    }
    return '';
  }
  // 把简介 DOM 转 BBCode 文本（保留图片为 [img]url[/img]、链接为 [url=..]..[/url]）
  function domToBBCode(node) {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue || '');
    if (node.nodeType !== 1) return '';
    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
    const kids = function () {
      let s = '';
      for (let i = 0; i < node.childNodes.length; i++) s += domToBBCode(node.childNodes[i]);
      return s;
    };
    if (tag === 'img') {
      const src = node.getAttribute('src') || '';
      return src && /^https?:/i.test(src) ? '[img]' + src + '[/img]\n' : '';
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      return '[url=' + href + ']' + kids() + '[/url]';
    }
    if (tag === 'br') return '\n';
    if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'div' || tag === 'tr' || tag === 'li') return kids() + '\n';
    if (tag === 'b' || tag === 'strong') return '[b]' + kids() + '[/b]';
    if (tag === 'i' || tag === 'em') return '[i]' + kids() + '[/i]';
    return kids();
  }
  // 按「副标题」标签行抓源站原始副标题（NexusPHP 通用表格结构）：
  // 如 HDHome：<tr><td>副标题</td><td>【大内密探之零零性性】10bit HEVC版本 情色系列第142部 国双语 简繁英字幕</td></tr>
  // 与旧内核按 td 文本匹配的口径一致，优先于 qB 中文片名兜底。
  function labeledSmallDescr(doc) {
    const labelRe = /^(?:副[\s\u3000]*标[\s\u3000]*题|副[\s\u3000]*標[\s\u3000]*題|小[\s\u3000]*标[\s\u3000]*题|Small\s*Description)$/i;
    const cells = Array.prototype.slice.call((doc || document).querySelectorAll('td, th'));
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const t = txt(c).replace(/\s+/g, '').replace(/[:：]$/, '');
      if (!labelRe.test(t)) continue;
      const tr = c.parentNode && c.parentNode.tagName === 'TR' ? c.parentNode : null;
      let val = '';
      if (tr) {
        const tds = Array.prototype.slice.call(tr.children).filter(function (n) {
          return n.tagName === 'TD' || n.tagName === 'TH';
        });
        const idx = tds.indexOf(c);
        const rest = tds.slice(idx >= 0 ? idx + 1 : 1);
        if (rest.length) val = txt(rest[rest.length - 1]);
      }
      if (!val && c.nextElementSibling) val = txt(c.nextElementSibling);
      val = String(val || '').replace(/\s+/g, ' ').trim();
      if (val && val.length > 1 && !labelRe.test(val.replace(/\s+/g, ''))) return val;
    }
    return '';
  }

  // doc 默认 document：既支持详情页直接打开时抓取，也支持后台 GM_xmlhttpRequest 抓来的 HTML DOM
  function scrapeDetailPage(doc, qbTitle) {
    doc = doc || document;
    qbTitle = qbTitle || '';
    const out = { name: '', small_descr: '', descr: '', mediainfo: '', url: '', dburl: '', screenshots: 0, qbTitle: qbTitle };
    // 标题：#top（NexusPHP 通用）→ h1 → title
    let name = firstText(['#top', 'h1'], doc);
    if (!name) name = doc.title || '';
    // 去掉「»」装饰、促销/折扣/进度标签（如 [50%、[免费]、[2x]、[限时]）
    name = cleanTitle(name);
    out.name = name;
    // 副标题优先级：NexusPHP「副标题」标签行原文（HDHome 等）→ 常见 id/class → h1 第二行；
    // 都抓不到时才由 deriveSmallDescr 退回 简介 ◎译名/◎片名 → qB 中文片名 → 标题 → 未命名
    out.small_descr = labeledSmallDescr(doc) || firstText(['#subtitle', '.subtitle', '.small_descr', '#top ~ h1', 'h1 + h1'], doc);
    // 简介容器
    const descrEl = doc.querySelector('#kdescr') || doc.querySelector('#kdescription') ||
                    doc.querySelector('.torrent-description') || doc.querySelector('#descr');
    if (descrEl) {
      const clone = descrEl.cloneNode(true);
      // 去掉 codemain / 折叠的 mediainfo，避免重复混进简介
      Array.prototype.forEach.call(clone.querySelectorAll('.codetop, .nexus-media-info-raw, .mediainfo-container'), function (e) {
        try { e.parentNode.removeChild(e); } catch (err) {}
      });
      // 再按内容剔除含 MediaInfo 特征的引用/代码块（如 [quote]General…Unique ID…[/quote]、blockquote、.spoiler-content）
      Array.prototype.forEach.call(clone.querySelectorAll('blockquote, .spoiler-content, .codemain, pre'), function (e) {
        if (looksLikeMediaInfo(txt(e))) {
          try { e.parentNode.removeChild(e); } catch (err) {}
        }
      });
      out.descr = stripBdInfoFromDescr(stripMediaInfoFromDescr(domToBBCode(clone))).replace(/\n{3,}/g, '\n\n').trim();
    }
    // 截图：简介内所有 img（去重）
    const imgSet = {};
    const scope = descrEl || doc;
    Array.prototype.forEach.call(scope.querySelectorAll('img[src]'), function (im) {
      const s = im.getAttribute('src') || '';
      if (/^https?:/i.test(s) && !/logo|icon|avatar|flag|spacer|rating|star/i.test(s)) imgSet[s] = 1;
    });
    out.screenshots = Object.keys(imgSet).length;
    // MediaInfo：优先 .codemain / .nexus-media-info-raw / #kmediainfo / #kdescr 内 pre
    const miCands = ['.nexus-media-info-raw', '#kmediainfo', '.mediainfo-container .mediainfo-full pre',
      '.mediainfo-container pre', 'pre.codemain', '.codemain', '.spoiler-content pre', '.spoiler-content',
      '#kdescr pre', 'blockquote pre', 'pre'];
    const miRe = /general|unique id|format|duration|video|audio|bit rate|文件|编码/i;
    for (let i = 0; i < miCands.length; i++) {
      const nodes = doc.querySelectorAll(miCands[i]);
      for (let j = 0; j < nodes.length; j++) {
        const v = txt(nodes[j]);
        if (v && miRe.test(v) && v.length > 40) { out.mediainfo = v; break; }
      }
      if (out.mediainfo) break;
    }
    // 兜底：若 MediaInfo 以 [quote]General…[/quote] 纯文本贴在简介里（无 .codemain/pre 包裹），
    // 先从「未清理」的原始简介提取出来，避免下面把简介里的 MediaInfo 引用剔除后导致 MediaInfo 框变空。
    if (!out.mediainfo && descrEl) {
      const rawTxt = domToBBCode(descrEl);
      const mIdx = rawTxt.search(/General\b|通用|唯一 ?ID|Unique ?ID|完整 ?名称/i);
      if (mIdx > -1) {
        const rest = rawTxt.slice(mIdx);
        const mEnd = rest.search(/(?:\[img\]|!\[)|\n\s*(?:截图|海报|Screenshots?|Trailer|预告|◎)/i);
        const cand = (mEnd > -1 ? rest.slice(0, mEnd) : rest.slice(0, 6000)).replace(/^\[\/?quote\]\s*/gim, '').trim();
        if (looksLikeMediaInfo(cand)) out.mediainfo = cand;
      }
    }
    // MediaInfo 兜底剔除截图行与源站 UI 按钮/段落标题，只留纯媒体信息
    out.mediainfo = cleanMediaInfoUi(stripImgLines(out.mediainfo));
    // IMDb / 豆瓣：#kimdb / #kdouban 或全页链接
    const html = (doc.documentElement && doc.documentElement.innerHTML) || '';
    const mImdb = html.match(/https?:\/\/(?:www\.)?imdb\.com\/title\/tt\d+/i);
    if (mImdb) out.url = mImdb[0];
    const mDouban = html.match(/https?:\/\/(?:movie\.)?douban\.com\/subject\/\d+/i);
    if (mDouban) out.dburl = mDouban[0];
    // 副标题兜底：简介 ◎片名/◎译名 → qB 中文片名 → 标题 → 未命名，永不为空
    out.small_descr = deriveSmallDescr(out);
    return out;
  }

  // 在源站详情页：检测到转发标记后，由新桥自行抓取全量数据并跳 rousi.pro 自行填表（不点旧浮球）
  function autoScrapeOnDetailPage() {
    const flag = location.search + location.hash;
    if (flag.indexOf(FORWARD_FLAG) < 0) return;
    let tries = 0;
    const timer = setInterval(function () {
      const hasTitle = !!(document.querySelector('#top') || document.querySelector('h1'));
      const hasDescr = !!document.querySelector('#kdescr, #kdescription, .torrent-description, .codemain, .nexus-media-info-raw');
      if (hasTitle && (hasDescr || tries > 12)) {
        clearInterval(timer);
        try {
          const data = scrapeDetailPage();
          console.info('[肉丝桥] 自行抓取完成', Object.keys(data).filter(function (k) { return data[k]; }));
          if (!data.name) {
            console.warn('[肉丝桥] 未抓到标题，放弃');
            return;
          }
          try { GM_setValue('rousi_pending_fill', JSON.stringify({ ts: Date.now(), data: data, from: 'self-scrape' })); } catch (e) {}
          const target = 'https://rousi.pro/upload';
          let win = null;
          try { win = window.open(target, '_blank'); } catch (e) {}
          if (win) {
            showFillTip('肉丝桥已抓取详情页',
              '标题 / 简介 / 截图(' + data.screenshots + '张) / MediaInfo 已抓取，正在打开 rousi.pro 自动填表…' +
              '<br><span style="color:#6b7280">若未弹出新页，请点下方按钮：</span>' + openLinkBtn(target, '打开 rousi.pro 自动填表 →'),
              { ttl: 60000 });
          } else {
            // 浏览器拦截了定时器里的 window.open：给出真实可点按钮，点击不受拦截
            showFillTip('已抓取完成，请点按钮打开',
              '标题 / 简介 / 截图(' + data.screenshots + '张) / MediaInfo 已抓好，浏览器拦截了自动弹窗。<br>' +
              openLinkBtn(target, '点此打开 rousi.pro 自动填表 →'),
              { ttl: 0 });
          }
        } catch (e) { console.warn('[肉丝桥] 详情页抓取失败', e); }
      } else if (++tries > 60) {
        clearInterval(timer);
        console.warn('[肉丝桥] 等待详情页渲染超时，请确认详情页网址正确并已登录该站');
      }
    }, 400);
  }

  // ---- 命令执行 ----
  async function execCommand(cmd, payload) {
    payload = payload || {};
    if (cmd === 'autoGrab') {
      // 一步转发：前端已在用户点击的同步手势里打开 rousi.pro/upload，
      // 桥只做后台 GM_xmlhttpRequest 抓详情页 → 解析 → 写 GM 待填数据（带该站登录态 Cookie），
      // 绝不在这里异步 window.open，避免被弹窗拦截造成多一次跳转。
      const detailUrl = String(payload.detailUrl || '').trim();
      if (!detailUrl || !/^https?:\/\//i.test(detailUrl)) {
        await sendResult(cmd, false, null, '缺少源站详情页链接：请在转种工具粘贴该种子的详情页网址后重试');
        return;
      }
      try {
        const r = await gmRequest({ method: 'GET', url: detailUrl, timeout: 20000 });
        const doc = new DOMParser().parseFromString(r.responseText || '', 'text/html');
        const data = scrapeDetailPage(doc, payload.qbTitle || '');
        data.qbTitle = payload.qbTitle || '';
        data.site = payload.site || '';
        data.torrentHash = String(payload.hash || '').trim().toLowerCase();
        data.torrentQbId = String(payload.qbId || '').trim();
        try {
          GM_setValue('rousi_pending_fill', JSON.stringify({ ts: Date.now(), data: data, from: 'bg-grab' }));
        } catch (e) { console.warn('[肉丝桥] 写入待填数据失败', e); }
        const info = deriveFields(data);
        await sendResult(cmd, !!data.name, {
          name: data.name,
          small_descr: info.small_descr,
          screenshots: data.screenshots,
          mediainfo: !!data.mediainfo
        }, data.name ? '' : '后台抓取未解析到标题，请确认已登录该源站且详情页链接正确');
      } catch (e) {
        console.warn('[肉丝桥] 后台抓取详情页失败', e);
        await sendResult(cmd, false, null, '后台抓取详情页失败：' + (e && e.message ? e.message : '网络错误') +
          '（请确认已登录该源站且已安装支持 @connect * 的 1.4.0 桥）');
      }
      return;
    }

    if (cmd === 'openDetail') {
      // 打开源站详情页并带上转发标识，详情页加载后由新桥 autoScrapeOnDetailPage 自行抓取全量并跳 rousi.pro 填表
      const url = payload.url || payload.detailUrl || '';
      if (!url) {
        await sendResult(cmd, false, null, '未提供源站详情页链接；请在转种工具粘贴该种子的详情页网址');
        return;
      }
      const target = url.indexOf('?') >= 0 ? url + '&' + FORWARD_FLAG : url + '?' + FORWARD_FLAG;
      let win = null;
      try { win = window.open(target, '_blank'); } catch (e) {}
      if (!win) {
        showFillTip('浏览器拦截了自动打开', '请点下方按钮打开源站详情页，新桥会自行抓取并填表：' + openLinkBtn(target, '打开源站详情页 →'), { ttl: 0 });
      }
      await sendResult(cmd, !!win, { opened: target, blocked: !win });
      return;
    }

    if (cmd === 'fillRousiForm') {
      // 双保险：① 桥自有 GM 存待填数据，落地页由桥自己填进 React 表单（不怕 SPA 吞 hash / 跨脚本 GM 隔离）
      //         ② 仍带内核 #separator# hash，若内核链路就绪也能协同补简介/截图
      const publishUrl = payload.publishUrl || 'https://rousi.pro/upload';
      const title = payload.title || payload.name || '';
      const raw = {
        name: title,
        small_descr: payload.small_descr || payload.group || '',
        descr: payload.descr || '',
        type: payload.type || guessType(title),
        url: payload.url || '',
        dburl: payload.dburl || '',
        mediainfo: payload.mediainfo || ''
      };
      try { GM_setValue('rousi_pending_fill', JSON.stringify({ ts: Date.now(), data: raw })); } catch (e) {}
      const jump = kernelDictToString(raw);
      const target = publishUrl.split('#')[0] + '#separator#' + encodeURI(jump);
      try {
        window.dispatchEvent(new CustomEvent('rousi:autofill', { detail: raw }));
      } catch (e) { /* 忽略 */ }
      if (location.hostname.indexOf('rousi.pro') >= 0) {
        // 已在 rousi.pro：直接就地填表（不刷新，避免 SPA 吞 hash 丢数据），并把地址补上 hash
        try { history.replaceState(null, '', target); } catch (e) {}
        const ok = await fillUploadPage(raw);
        await sendResult(cmd, true, {
          mode: 'bridge-self-fill',
          filled: Object.keys(raw).filter(function (k) { return raw[k]; }),
          ok: ok, target: target
        });
      } else {
        window.open(target, '_blank');
        await sendResult(cmd, true, {
          mode: 'bridge-pending-fill',
          filled: Object.keys(raw).filter(function (k) { return raw[k]; }),
          target: target
        });
      }
      return;
    }

    if (cmd === 'injectScreenshots') {
      const shots = payload.screenshots || [];
      // 简介图片/MediaInfo 需从源站详情页抓取；这里仅通知，实际注入由内核完成
      try {
        window.dispatchEvent(new CustomEvent('rousi:inject-screenshots', { detail: shots }));
      } catch (e) { /* 忽略 */ }
      await sendResult(cmd, true, { screenshots: Array.isArray(shots) ? shots.length : shots, note: '截图由源站详情页内核抓取注入' });
      return;
    }

    if (cmd === 'fetchNewTorrent') {
      // 读取 rousi.pro 发布后的新种下载链接（尝试抓取页面中 .torrent 下载 a 链接）
      let link = '';
      try {
        const anchors = document.querySelectorAll('a[href*=".torrent"], a[href*="download"], a[href^="magnet:"]');
        for (let i = 0; i < anchors.length; i++) {
          const h = anchors[i].getAttribute('href') || '';
          if (h) { link = new URL(h, location.href).href; break; }
        }
      } catch (e) { /* 忽略 */ }
      await sendResult(cmd, !!link, { torrentUrl: link }, link ? '' : '当前页面未找到新种子下载链接，请手动下载并加回 qB');
      return;
    }

    await sendResult(cmd, false, null, '未知命令：' + cmd);
  }

  // ---- 轮询命令队列 ----
  async function pollCommands() {
    if (busy) return;
    busy = true;
    try {
      const r = await gmRequest({ method: 'GET', url: localUrl('/api/bridge/poll') + '?ver=' + encodeURIComponent(BRIDGE_VER) });
      if (r.status === 200) {
        const data = JSON.parse(r.responseText || '{}');
        const cmds = Array.isArray(data.commands) ? data.commands : [];
        for (let i = 0; i < cmds.length; i++) {
          console.info('[肉丝桥] 收到命令', cmds[i].cmd, cmds[i].payload);
          await execCommand(cmds[i].cmd, cmds[i].payload);
        }
      }
    } catch (e) { /* 本地服务未启动时静默 */ }
    busy = false;
  }

  // ---- 启动 ----
  detectPort().then(function (found) {
    console.info('[肉丝桥] ' + (found ? '已连接本地服务 http://127.0.0.1:' + port : '暂未发现本地服务，将自动重连'));
    autoScrapeOnDetailPage();
    tryAutofillOnUploadPage();
    refreshProxyCfg();
    tickHeartbeat();
    pollCommands();
    setInterval(tickHeartbeat, HEARTBEAT_INTERVAL);
    setInterval(pollCommands, POLL_INTERVAL);
    setInterval(refreshProxyCfg, PROXY_REFRESH_INTERVAL);
  });
})();
