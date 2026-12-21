// ==UserScript==
// @name         X 原图归档助手
// @name:en      X Original Image Archiver
// @namespace    https://github.com/BAKE-bread/scripts-toolbox
// @version      3.3.0
// @description  批量归档 X（Twitter）喜欢列表与用户主页媒体的原图（name=orig）；兼容新旧两版前端；支持后台标签页防休眠下载、内存直读关注状态降 CPU、首帧防闪烁瀑布流加宽、敏感图/引用图/混合贴、低清图升级与双份冗余存储。
// @description:en  Batch-archive original-resolution (name=orig) images from X (Twitter) likes and profile media tabs. Supports background-tab downloading via Web Worker timer, zero-menu in-memory follow detection, zero-flicker wider timeline at document-start, old/new X frontends, and low-res upgrade.
// @author       BAKE-bread
// @license      MIT
// @homepageURL  https://github.com/BAKE-bread/scripts-toolbox/tree/main/tampermonkey/x-media-archiver
// @supportURL   https://github.com/BAKE-bread/scripts-toolbox/issues
// @updateURL    https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-media-archiver/x-media-archiver.user.js
// @downloadURL  https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-media-archiver/x-media-archiver.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @connect      pbs.twimg.com
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        unsafeWindow
// @run-at       document-start
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // =========================================================================
  // 1. 配置与常量 (CONFIG)
  // =========================================================================
  const CONFIG = {
    VERSION: 1, // 保持 v1 键名，无缝继承历史数据与 origCache
    BATCH_LIMIT: 100,
    BATCH_LIMIT_MIN: 10,
    BATCH_LIMIT_MAX: 500,
    COMMIT_DEBOUNCE_MS: 2500,
    BACKUP_EVERY_N_COMMITS: 10,
    RENDER_MIN_INTERVAL_MS: 220,
    GAP_MIN_MS: 1000,
    GAP_DEFAULT_SEC: 2,
    CDN_GAP_MS: 320,
    UPGRADE_CDN_GAP_MS: 280,
    FOLLOW_RECHECK_AUTHOR_GAP_MS: 1200,
    FOLLOW_RECHECK_COOLDOWN_MS: 12 * 60 * 60 * 1000,
    ORIG_404_TTL_MS: 7 * 24 * 60 * 60 * 1000,
    CONSECUTIVE_403_CANARY_THRESHOLD: 12,
    SCROLL_STEP_RATIO: 0.82,
    SCROLL_MIN_STEP_PX: 360,
    SCROLL_SETTLE_MS: 900,
    PROFILE_SCROLL_SETTLE_MS: 1200,
    SCROLL_BOTTOM_WAIT_MS: 1400,
    STALL_ROUNDS_IDLE: 6,
    STALL_ROUNDS_SPINNER: 14,
    STALL_ROUNDS_LOCKED: 5,
    UNLIKE_GAP_MS: 8000,
    UNLIKE_WINDOW_MS: 15 * 60 * 1000,
    UNLIKE_WINDOW_LIMIT: 35,
    UNLIKE_CONFIRM_TIMEOUT_MS: 8000,
    UNLIKE_VANISH_CONFIRM_MS: 450,
    RECENT_UNLIKED_MAX: 120,
    BG_SCROLL_EXTRA_WAIT_MS: 400,
    MENU_TIMEOUT_MS: 2000,
    MEDIA_READY_TIMEOUT_MS: 2500,
    FETCH_TIMEOUT_MS: 60000,
    TRANSIENT_RETRY_DELAYS: [1500, 3500],
    MAX_CONVERT_PIXELS: 60000000,
    JPEG_QUALITY: 0.95,
    PAGE_ROWS: 50,
    DEFAULT_WATERFALL_PHYSICAL_PX: 1200,
    WATERFALL_MIN_PX: 600,
    WATERFALL_MAX_PX: 2400,
    GLOBAL_LOCK_NAME: 'xla-global-x-run',
    GLOBAL_LAYOUT_KEY: 'xla-v1-global-layout',
    IDB_NAME: 'xla-dir-handles-v1',
    IDB_STORE: 'handles',
    RESERVED_PATHS: new Set([
      'home', 'explore', 'notifications', 'messages', 'settings', 'i', 'search',
      'compose', 'intent', 'login', 'logout', 'signup', 'tos', 'privacy', 'jobs',
      'hashtag', 'lists', 'bookmarks', 'communities', 'premium', 'grok', 'download',
      'articles', 'chat', 'calls', 'money', 'history',
    ]),
    NON_X_FILE_PREFIX: /^(?:IMG_|DSC_|PXL_|Screenshot|ScreenShot|wx_camera|mmexport|MVIMG_|VID_|image_|photo_|wallpaper|unnamed|copy)/i,
  };

  // 启动时记录默认缩放 DPR（例如 Windows 150% 缩放下为 1.5，600 CSS px = 900 物理 px）
  // 后续用户若手动 Ctrl+滚轮 缩放页面，不与浏览器原生缩放对抗
  const INITIAL_DPR = Number(window.devicePixelRatio) > 0 ? window.devicePixelRatio : 1;

  // =========================================================================
  // 1.5 后台标签页无节流定时器 (BgTimer) —— 突破 Chrome 后台 5 分钟 60s 限频
  // =========================================================================
  const BgTimer = {
    _worker: null,
    _blobUrl: '',
    _refs: 0,
    _seq: 0,
    _callbacks: new Map(),
    _mode: 'idle', // 'idle' | 'worker' | 'fallback'

    acquire() {
      BgTimer._refs++;
      if (BgTimer._worker || BgTimer._refs > 1) return BgTimer._mode === 'worker';
      if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') {
        BgTimer._mode = 'fallback';
        return false;
      }
      try {
        const code = `const m=new Map();self.onmessage=e=>{const d=e.data;if(!d)return;if(d.op==='set'){m.set(d.id,setTimeout(()=>{m.delete(d.id);self.postMessage({id:d.id});},d.ms));}else if(d.op==='clear'){const t=m.get(d.id);if(t){clearTimeout(t);m.delete(d.id);}}};`;
        const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
        const worker = new Worker(blobUrl);
        worker.onmessage = e => {
          const id = e.data?.id;
          const fn = BgTimer._callbacks.get(id);
          if (fn) {
            BgTimer._callbacks.delete(id);
            try { fn(); } catch {}
          }
        };
        worker.onerror = () => {
          BgTimer._teardownWorker();
          BgTimer._mode = 'fallback';
        };
        BgTimer._worker = worker;
        BgTimer._blobUrl = blobUrl;
        BgTimer._mode = 'worker';
        return true;
      } catch {
        BgTimer._mode = 'fallback';
        return false;
      }
    },

    _teardownWorker() {
      if (BgTimer._worker) {
        try { BgTimer._worker.terminate(); } catch {}
        BgTimer._worker = null;
      }
      if (BgTimer._blobUrl) {
        try { URL.revokeObjectURL(BgTimer._blobUrl); } catch {}
        BgTimer._blobUrl = '';
      }
      // 将尚未触发的回调立即按剩余逻辑或安全清空（cancel 语义由调用方 clearTimeout 保证）
      BgTimer._callbacks.clear();
    },

    release() {
      BgTimer._refs = Math.max(0, BgTimer._refs - 1);
      if (BgTimer._refs === 0) {
        BgTimer._teardownWorker();
        BgTimer._mode = 'idle';
      }
    },

    isWorkerActive() {
      return Boolean(BgTimer._worker && BgTimer._mode === 'worker');
    },

    setTimeout(fn, ms) {
      const delay = Math.max(0, Number(ms) || 0);
      if (BgTimer._worker) {
        const id = ++BgTimer._seq;
        BgTimer._callbacks.set(id, fn);
        try {
          BgTimer._worker.postMessage({ op: 'set', id, ms: delay });
          return { worker: true, id };
        } catch {
          BgTimer._callbacks.delete(id);
        }
      }
      const tid = setTimeout(fn, delay);
      return { worker: false, id: tid };
    },

    clearTimeout(handle) {
      if (!handle) return;
      if (handle.worker) {
        BgTimer._callbacks.delete(handle.id);
        try { BgTimer._worker?.postMessage({ op: 'clear', id: handle.id }); } catch {}
      } else {
        clearTimeout(handle.id);
      }
    },
  };

  // =========================================================================
  // 2. 瀑布流宽度美化模块 (LayoutManager) —— 默认将 900px 物理宽度扩至 1200px
  // =========================================================================
  const LayoutManager = {
    STYLE_ID: 'xla-waterfall-width-style',

    loadPrefs() {
      const raw = GM_getValue(CONFIG.GLOBAL_LAYOUT_KEY, null);
      const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : true;
      const rawPx = Number(raw?.targetPx);
      const targetPx = Number.isFinite(rawPx)
        ? Math.max(CONFIG.WATERFALL_MIN_PX, Math.min(CONFIG.WATERFALL_MAX_PX, Math.round(rawPx)))
        : CONFIG.DEFAULT_WATERFALL_PHYSICAL_PX;
      return { enabled, targetPx };
    },

    savePrefs(prefs) {
      GM_setValue(CONFIG.GLOBAL_LAYOUT_KEY, {
        enabled: Boolean(prefs.enabled),
        targetPx: Math.max(CONFIG.WATERFALL_MIN_PX, Math.min(CONFIG.WATERFALL_MAX_PX, Math.round(Number(prefs.targetPx) || CONFIG.DEFAULT_WATERFALL_PHYSICAL_PX))),
      });
    },

    computeCssWidth(targetPhysicalPx) {
      // 默认缩放下按物理像素折算为 CSS 像素（150% 缩放：1200 -> 800px CSS；100% 缩放：1200 -> 1200px CSS）
      const cssW = Math.round(targetPhysicalPx / INITIAL_DPR);
      return Math.max(520, Math.min(1800, cssW));
    },

    apply(prefs = LayoutManager.loadPrefs()) {
      const mount = document.head || document.documentElement;
      if (!mount) return null;
      let style = document.getElementById(LayoutManager.STYLE_ID);
      if (!prefs.enabled) {
        style?.remove();
        return null;
      }
      const cssW = LayoutManager.computeCssWidth(prefs.targetPx);
      // X 新版外壳默认 1280px = 左侧导航(256) + 主栏(600) + 右栏(424)，按增量同步拓宽外壳防挤压
      const shellW = 680 + cssW;
      if (!style) {
        style = document.createElement('style');
        style.id = LayoutManager.STYLE_ID;
        mount.append(style);
      }
      style.textContent = `
        /* X 瀑布流宽度自适应加宽（目标 ${prefs.targetPx}px 物理宽 / ${cssW}px CSS @ DPR ${INITIAL_DPR}） */
        html, body, body > div, body > div > div, body > div > div > div, main {
          --x-main-column-width: ${cssW}px !important;
          --x-timeline-max-width: ${cssW}px !important;
        }
        body > div.mx-auto.w-full {
          max-width: min(100vw, ${shellW}px) !important;
        }
        /* 旧版前端（X 目前新旧灰度并存）：主栏 600 + 间距/右栏 450 = 1050 */
        [data-testid="primaryColumn"] {
          max-width: ${cssW}px !important;
          width: ${cssW}px !important;
        }
        main[role="main"] > div:has([data-testid="primaryColumn"]) {
          width: ${cssW + 450}px !important;
          max-width: ${cssW + 450}px !important;
        }
        [data-testid="primaryColumn"] .r-1ye8kvj {
          max-width: ${cssW}px !important;
        }
      `;
      return { cssW, shellW, targetPx: prefs.targetPx };
    },
  };

  // =========================================================================
  // 3. 通用工具、媒体地址解析与目录句柄持久化 (Utils, MediaURL, DirVault)
  // =========================================================================
  const Utils = {
    sleep(ms) {
      return new Promise(resolve => setTimeout(resolve, ms));
    },

    postError(message) {
      return Object.assign(new Error(message), { postLocal: true });
    },

    escapeRegExp(str) {
      return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    },

    formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '';
      if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
      if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
      return `${bytes} B`;
    },

    fnv1a(str) {
      let h = 0x811c9dc5;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
      }
      return (h >>> 0).toString(16).padStart(8, '0');
    },

    statusURL(value) {
      try {
        const u = new URL(value, location.origin);
        if (!['x.com', 'twitter.com'].includes(u.hostname)) return null;
        const m = u.pathname.match(/^\/([a-z0-9_]{1,15})\/status\/(\d+)(?:\/|$)/i);
        return m ? { author: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` } : null;
      } catch {
        return null;
      }
    },

    isExactStatusPermalink(value) {
      try {
        const u = new URL(value, location.origin);
        if (!['x.com', 'twitter.com'].includes(u.hostname)) return false;
        return /^\/([a-z0-9_]{1,15})\/status\/(\d+)\/?$/i.test(u.pathname);
      } catch {
        return false;
      }
    },

    readImageDimensions(buffer) {
      const b = new Uint8Array(buffer);
      if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
      }
      if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
        let i = 2;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) { i++; continue; }
          while (i < b.length && b[i] === 0xff) i++;
          const marker = b[i++];
          if (marker === 0xd9 || marker === 0xda) break;
          if (i + 1 >= b.length) break;
          const len = (b[i] << 8) | b[i + 1];
          if (len < 2 || i + len > b.length) break;
          if (
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
          ) {
            return {
              width: (b[i + 5] << 8) | b[i + 6],
              height: (b[i + 3] << 8) | b[i + 4],
            };
          }
          i += len;
        }
      }
      if (
        b.length >= 30 &&
        b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
      ) {
        const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
        if (chunk === 'VP8X') {
          return {
            width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
            height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
          };
        }
        if (chunk === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
          return {
            width: (b[26] | (b[27] << 8)) & 0x3fff,
            height: (b[28] | (b[29] << 8)) & 0x3fff,
          };
        }
        if (chunk === 'VP8L') {
          const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
          return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
      }
      return null;
    },
  };

  const MediaURL = {
    parse(value) {
      try {
        const u = new URL(value);
        if (u.protocol !== 'https:' || u.hostname !== 'pbs.twimg.com') return null;
        const m = u.pathname.match(/^\/media\/([\w-]+)(?:\.(jpg|jpeg|png|webp))?$/i);
        if (!m) return null;
        const paramFmt = (u.searchParams.get('format') || '').toLowerCase();
        if (paramFmt === 'gif') return null;
        const extFmt = (m[2] || '').toLowerCase();
        const rawFmt = ['png', 'webp', 'jpg', 'jpeg'].includes(paramFmt)
          ? paramFmt
          : (['png', 'webp', 'jpg', 'jpeg'].includes(extFmt) ? extFmt : 'jpg');
        const format = rawFmt === 'jpeg' ? 'jpg' : rawFmt;
        const name = (u.searchParams.get('name') || '').toLowerCase();
        return { id: m[1], format, name, raw: u.href };
      } catch {
        return null;
      }
    },

    build(id, format = 'jpg', name = 'orig') {
      return `https://pbs.twimg.com/media/${id}?format=${format}&name=${name}`;
    },

    isOrigURL(value) {
      const p = MediaURL.parse(value);
      return Boolean(p && p.name === 'orig');
    },

    originalJPEG(value) {
      const p = MediaURL.parse(value);
      return p ? MediaURL.build(p.id, 'jpg', 'orig') : null;
    },

    originalPreferred(value) {
      const p = MediaURL.parse(value);
      if (!p) return null;
      return MediaURL.build(p.id, p.format === 'png' ? 'png' : 'jpg', 'orig');
    },

    pageImage(value) {
      const p = MediaURL.parse(value);
      return p ? p.raw : null;
    },

    mediaId(value) {
      const p = MediaURL.parse(value);
      if (!p) throw new Error('不是可识别的 X 媒体地址');
      return p.id;
    },

    fileName(value) {
      return `${MediaURL.mediaId(value)}.jpg`;
    },

    same(a, b) {
      const pa = MediaURL.parse(a);
      const pb = MediaURL.parse(b);
      return Boolean(pa && pb && pa.id === pb.id);
    },

    looksLikeXMediaFile(fileName, knownMids) {
      const m = fileName.match(/^([A-Za-z0-9_-]{8,30})\.jpg$/i);
      if (!m) return null;
      const mid = m[1];
      if (knownMids?.has(mid)) return mid;
      if (CONFIG.NON_X_FILE_PREFIX.test(mid)) return null;
      if (mid.length < 12 || mid.length > 22 || /^\d+$/.test(mid)) return null;
      return mid;
    },

    candidates(img, manualInput = '') {
      const parsed = MediaURL.parse(img.url) || (img.sources || []).map(MediaURL.parse).find(Boolean);
      if (!parsed) return [];
      const detectedFmt =
        (img.sources || []).map(MediaURL.parse).find(p => p && p.id === parsed.id)?.format || parsed.format;
      const list = [];

      const manual = MediaURL.parse(manualInput);
      if (manual && manual.id === parsed.id) list.push(manual.raw);

      if (detectedFmt === 'png') list.push(MediaURL.build(parsed.id, 'png', 'orig'));
      list.push(MediaURL.build(parsed.id, 'jpg', 'orig'));
      list.push(MediaURL.build(parsed.id, 'jpg', '4096x4096'));
      list.push(MediaURL.build(parsed.id, 'jpg', 'large'));

      for (const s of [img.url, ...(img.sources || [])]) {
        const ps = MediaURL.parse(s);
        if (ps && ps.id === parsed.id) list.push(ps.raw);
      }
      return [...new Set(list)].slice(0, 5);
    },
  };

  const DirVault = {
    open() {
      return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no-idb')); return; }
        const req = indexedDB.open(CONFIG.IDB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(CONFIG.IDB_STORE)) {
            req.result.createObjectStore(CONFIG.IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },

    async save(key, handle) {
      try {
        const db = await DirVault.open();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(CONFIG.IDB_STORE, 'readwrite');
          tx.objectStore(CONFIG.IDB_STORE).put(handle, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch {}
    },

    async load(key) {
      try {
        const db = await DirVault.open();
        const handle = await new Promise((resolve, reject) => {
          const tx = db.transaction(CONFIG.IDB_STORE, 'readonly');
          const req = tx.objectStore(CONFIG.IDB_STORE).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
        db.close();
        return handle;
      } catch {
        return null;
      }
    },
  };

  // =========================================================================
  // 4. 页面上下文识别与 X 内存数据桥接 (PageContext & XStore)
  //    兼容 2026-12 新版 X（Relay Store + 无 data-testid）与旧版 X（Redux）
  // =========================================================================
  const PageContext = {
    currentAccount() {
      // 1) 新版 X 全局初始化数据（最稳且无语言依赖）
      try {
        const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        const name = pageWin.__INITIAL_DATA__?.viewerScreenName;
        if (typeof name === 'string' && /^[a-z0-9_]{1,15}$/i.test(name)) return name;
      } catch {}

      // 2) 旧版 data-testid
      const legacy = document.querySelector('[data-testid="AppTabBar_Profile_Link"]');
      if (legacy?.href) {
        try {
          const m = new URL(legacy.href).pathname.match(/^\/([a-z0-9_]{1,15})\/?$/i);
          if (m) return m[1];
        } catch {}
      }

      // 3) 新版语义化侧栏链接（aria-label="个人资料" / "Profile" / "プロフィール" 等）
      for (const a of document.querySelectorAll('header a[href], nav a[href]')) {
        const label = (a.getAttribute('aria-label') || a.textContent || '').trim();
        if (!/^(个人资料|個人資料|profile|プロフィール|프로필)$/i.test(label)) continue;
        try {
          const m = new URL(a.href, location.origin).pathname.match(/^\/([a-z0-9_]{1,15})\/?$/i);
          if (m && !CONFIG.RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
        } catch {}
      }

      // 4) 兜底：左侧 nav 中唯一的单段非保留路径用户名链接
      for (const a of document.querySelectorAll('nav a[href^="/"]')) {
        const href = a.getAttribute('href') || '';
        const m = href.match(/^\/([a-z0-9_]{1,15})\/?$/i);
        if (m && !CONFIG.RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
      }

      return '';
    },

    detect() {
      const owner = PageContext.currentAccount();
      if (!owner) return null;

      const path = location.pathname;
      const search = new URLSearchParams(location.search);

      if (
        /^\/i\/history\/likes\/?$/.test(path) ||
        new RegExp(`^\\/${Utils.escapeRegExp(owner)}\\/likes\\/?$`, 'i').test(path)
      ) {
        return {
          kind: 'likes',
          subMode: 'likes',
          filter: '',
          owner,
          target: owner,
          storageScope: owner.toLowerCase(),
          routeKey: `likes:${owner.toLowerCase()}`,
          title: 'X 喜欢原图归档',
          subtitle: `@${owner}`,
        };
      }

      const mediaMatch = path.match(/^\/([A-Za-z0-9_]{1,15})\/media\/?$/);
      if (mediaMatch && !CONFIG.RESERVED_PATHS.has(mediaMatch[1].toLowerCase())) {
        const target = mediaMatch[1];
        const filter = (search.get('filter') || '').toLowerCase();
        const subMode = filter === 'photo' ? 'photo-grid' : (filter === 'video' ? 'video-feed' : 'media-auto');
        const subLabel = filter === 'photo' ? '照片/混合网格' : (filter === 'video' ? '视频子页' : '媒体页');
        return {
          kind: 'profile',
          subMode,
          filter,
          owner,
          target,
          storageScope: `${owner.toLowerCase()}-profile-${target.toLowerCase()}`,
          routeKey: `profile:${target.toLowerCase()}:media:${filter || 'default'}`,
          title: `主页原图 · @${target}`,
          subtitle: subLabel,
        };
      }

      const profileMatch = path.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
      if (profileMatch && !CONFIG.RESERVED_PATHS.has(profileMatch[1].toLowerCase())) {
        const target = profileMatch[1];
        return {
          kind: 'profile',
          subMode: 'timeline',
          filter: '',
          owner,
          target,
          storageScope: `${owner.toLowerCase()}-profile-${target.toLowerCase()}`,
          routeKey: `profile:${target.toLowerCase()}:timeline`,
          title: `主页原图 · @${target}`,
          subtitle: '帖子流',
        };
      }

      return null;
    },
  };

  /**
   * 内存数据桥接（零额外 API 请求）：
   * 1) 新版 X：定位 RelayEnvironment -> getStore().getSource()，O(1) 读取 TweetResults:<id> 的全部 ApiMediaEntity
   * 2) 旧版 X：回退定位 #react-root Redux Store -> entities.tweets.entities[id]
   */
  const XStore = {
    _relayEnvs: [],
    _reduxStore: null,
    _triedAt: 0,
    _missCount: 0,

    _getPageDoc() {
      return typeof unsafeWindow !== 'undefined' && unsafeWindow.document ? unsafeWindow.document : document;
    },

    _relayHasTweets(env) {
      try {
        const ids = env.getStore().getSource().getRecordIDs();
        return ids.some(k => k.startsWith('TweetResults:') || k.startsWith('Tweet:'));
      } catch {
        return false;
      }
    },

    _hasActiveTweetStore() {
      if (XStore._reduxStore) return true;
      return XStore._relayEnvs.some(env => XStore._relayHasTweets(env));
    },

    _locateStores({ force = false } = {}) {
      if (XStore._hasActiveTweetStore()) return;
      const cooldown = Math.min(6000, 1200 * Math.pow(2, Math.min(XStore._missCount, 3)));
      if (!force && Date.now() - XStore._triedAt < cooldown) return;
      XStore._triedAt = Date.now();
      try {
        const doc = XStore._getPageDoc();
        const roots = [];
        const legacyRoot = doc.querySelector('#react-root');
        if (legacyRoot) roots.push(legacyRoot);
        for (const ch of doc.body?.children || []) {
          if (ch.tagName === 'DIV' && Object.keys(ch).some(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'))) {
            if (!roots.includes(ch)) roots.push(ch);
          }
        }

        const seenEnvs = new Set(XStore._relayEnvs);
        for (const el of roots) {
          const fk = Object.keys(el).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
          if (!fk) continue;
          let rootFiber = el[fk];
          while (rootFiber?.return) rootFiber = rootFiber.return;

          const visited = new Set();
          const stack = rootFiber ? [rootFiber] : [];
          let steps = 0;
          while (stack.length && steps < 30000) {
            const f = stack.pop();
            if (!f || visited.has(f)) continue;
            visited.add(f);
            steps++;

            const p = f.memoizedProps;
            if (p && typeof p === 'object') {
              const v = p.value;
              for (const env of [v?.environment, v, p.environment]) {
                if (
                  env &&
                  typeof env === 'object' &&
                  !seenEnvs.has(env) &&
                  typeof env.getStore === 'function' &&
                  typeof env.getStore()?.getSource === 'function'
                ) {
                  seenEnvs.add(env);
                  XStore._relayEnvs.push(env);
                }
              }
              if (!XStore._reduxStore) {
                const reduxCand = p.store || v?.store || f.stateNode?.store;
                if (reduxCand && typeof reduxCand.getState === 'function') {
                  const st = reduxCand.getState();
                  if (st?.entities?.tweets?.entities) {
                    XStore._reduxStore = reduxCand;
                    XStore._missCount = 0;
                    return;
                  }
                }
              }
            }
            if (f.sibling) stack.push(f.sibling);
            if (f.child) stack.push(f.child);
          }
        }
        if (XStore._hasActiveTweetStore()) {
          XStore._missCount = 0;
        } else {
          XStore._missCount++;
        }
      } catch {
        XStore._missCount++;
      }
    },

    hasStore() {
      XStore._locateStores();
      return XStore._hasActiveTweetStore();
    },

    async ensureReady(ctrl, timeoutMs = 2000) {
      XStore._locateStores({ force: true });
      if (XStore._hasActiveTweetStore()) return true;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (ctrl) await ctrl.wait(150);
        else await Utils.sleep(150);
        XStore._locateStores({ force: true });
        if (XStore._hasActiveTweetStore()) return true;
      }
      return false;
    },

    _readFromRelayEnv(env, tweetId) {
      const source = env?.getStore?.()?.getSource?.();
      if (!source) return null;
      const rootRec = source.get(`TweetResults:${tweetId}`) || source.get(`Tweet:${tweetId}`);
      if (!rootRec) return null;

      const ownPhotos = [];
      const quotedPhotos = [];
      const seenOwnMids = new Set();
      const seenQuotedMids = new Set();
      let ownHasVideo = false;
      let quotedHasVideo = false;

      // 定向读取（不做全图遍历，避免穿过 core→user→置顶帖等串入其它帖子的图片）
      const deref = v => (v && v.__ref ? source.get(v.__ref) : (v && typeof v === 'object' ? v : null));
      const derefList = v => {
        if (!v) return [];
        if (Array.isArray(v.__refs)) return v.__refs.map(r => source.get(r)).filter(Boolean);
        if (Array.isArray(v)) return v.map(deref).filter(Boolean);
        return [];
      };
      // TweetResults -> result(Tweet | TweetWithVisibilityResults -> tweet)
      const tweetOf = rec => {
        let t = rec;
        for (let i = 0; i < 4 && t; i++) {
          if (t.__typename === 'Tweet' || t.media_entities2 || t.legacy) return t;
          t = deref(t.result) || deref(t.tweet);
        }
        return t;
      };
      const mediaListOf = t => {
        if (!t) return [];
        // 合并 media_entities2 与 legacy.extended_entities / entities，避免 stub 缺 media_url_https 导致漏图
        const legacy = deref(t.legacy);
        const ext = deref(legacy?.extended_entities);
        const ent = deref(legacy?.entities);
        const combined = [
          ...derefList(t.media_entities2),
          ...derefList(ext?.media),
          ...derefList(ent?.media),
        ];
        if (combined.length) return combined;
        // 转推帖的媒体位于 retweeted_status_result 内
        const rt = deref(t.retweeted_status_result) || deref(legacy?.retweeted_status_result);
        const rtTweet = rt ? tweetOf(rt) : null;
        if (rtTweet && rtTweet !== t) {
          const rtLegacy = deref(rtTweet.legacy);
          return [
            ...derefList(rtTweet.media_entities2),
            ...derefList(deref(rtLegacy?.extended_entities)?.media),
            ...derefList(deref(rtLegacy?.entities)?.media),
          ];
        }
        return [];
      };
      const quotedOf = t => {
        if (!t) return null;
        const legacy = deref(t.legacy);
        const q = deref(t.quoted_tweet_results) || deref(t.quoted_status_result) || deref(legacy?.quoted_status_result);
        if (q) return tweetOf(q);
        const rt = deref(t.retweeted_status_result) || deref(legacy?.retweeted_status_result);
        const rtTweet = rt ? tweetOf(rt) : null;
        if (rtTweet && rtTweet !== t) {
          const rtLegacy = deref(rtTweet.legacy);
          const rq = deref(rtTweet.quoted_tweet_results) || deref(rtTweet.quoted_status_result) || deref(rtLegacy?.quoted_status_result);
          return rq ? tweetOf(rq) : null;
        }
        return null;
      };

      let isQuoted = false;
      const walk = node => {
        if (!node || typeof node !== 'object') return;
        if (node.__typename === 'ApiMediaEntity' || (node.media_url_https && node.type)) {
          if (node.type === 'video' || node.type === 'animated_gif') {
            if (isQuoted) quotedHasVideo = true;
            else ownHasVideo = true;
            return;
          }
          if (node.type === 'photo' && typeof node.media_url_https === 'string') {
            const orig = MediaURL.originalPreferred(node.media_url_https);
            if (!orig) return;
            const mid = MediaURL.mediaId(orig);
            if (isQuoted) {
              if (!seenQuotedMids.has(mid) && !seenOwnMids.has(mid)) {
                seenQuotedMids.add(mid);
                quotedPhotos.push({
                  index: quotedPhotos.length + 1,
                  url: orig,
                  sources: [node.media_url_https],
                  file: MediaURL.fileName(orig),
                  quoted: true,
                });
              }
            } else if (!seenOwnMids.has(mid)) {
              seenOwnMids.add(mid);
              ownPhotos.push({
                index: ownPhotos.length + 1,
                url: orig,
                sources: [node.media_url_https],
                file: MediaURL.fileName(orig),
                quoted: false,
              });
            }
          }
        }
      };

      const tweet = tweetOf(rootRec);
      for (const m of mediaListOf(tweet)) walk(m);
      const qt = quotedOf(tweet);
      if (qt && qt !== tweet) {
        isQuoted = true;
        for (const m of mediaListOf(qt)) walk(m);
      }
      return { ownPhotos, ownHasVideo, quotedPhotos, quotedHasVideo };
    },

    _readFromRelay(tweetId) {
      for (const env of XStore._relayEnvs) {
        const res = XStore._readFromRelayEnv(env, tweetId);
        if (res) return res;
      }
      return null;
    },

    _readFromRedux(tweetId) {
      const tweets = XStore._reduxStore?.getState?.()?.entities?.tweets?.entities;
      const tweet = tweets?.[tweetId];
      if (!tweet) return null;

      const parseArr = (arr, quoted) => {
        const photos = [];
        const seenMids = new Set();
        let hasVideo = false;
        if (!Array.isArray(arr)) return { photos, hasVideo };
        for (const m of arr) {
          if (!m) continue;
          if (m.type === 'video' || m.type === 'animated_gif') { hasVideo = true; continue; }
          if (m.type === 'photo' && m.media_url_https) {
            const orig = MediaURL.originalPreferred(m.media_url_https);
            if (!orig) continue;
            const mid = MediaURL.mediaId(orig);
            if (seenMids.has(mid)) continue;
            seenMids.add(mid);
            photos.push({
              index: photos.length + 1,
              url: orig,
              sources: [m.media_url_https],
              file: MediaURL.fileName(orig),
              quoted,
            });
          }
        }
        return { photos, hasVideo };
      };

      const targetTweet = tweet.retweeted_status_id_str && tweets[tweet.retweeted_status_id_str]
        ? tweets[tweet.retweeted_status_id_str]
        : tweet;
      const own = parseArr(targetTweet.extended_entities?.media || targetTweet.entities?.media, false);
      let quoted = { photos: [], hasVideo: false };
      if (targetTweet.quoted_status_id_str && tweets[targetTweet.quoted_status_id_str]) {
        const qt = tweets[targetTweet.quoted_status_id_str];
        quoted = parseArr(qt.extended_entities?.media || qt.entities?.media, true);
      }
      return {
        ownPhotos: own.photos,
        ownHasVideo: own.hasVideo,
        quotedPhotos: quoted.photos,
        quotedHasVideo: quoted.hasVideo,
      };
    },

    readTweetMedia(tweetId) {
      try {
        XStore._locateStores();
        if (XStore._relayEnvs.length) {
          const fromRelay = XStore._readFromRelay(tweetId);
          if (fromRelay) return fromRelay;
        }
        if (XStore._reduxStore) return XStore._readFromRedux(tweetId);
        return null;
      } catch {
        return null;
      }
    },

    _readFollowFromRelayEnv(env, tweetId, expectedAuthor = '') {
      const source = env?.getStore?.()?.getSource?.();
      if (!source) return 'unknown';
      const rootRec = source.get(`TweetResults:${tweetId}`) || source.get(`Tweet:${tweetId}`);
      if (!rootRec) return 'unknown';
      const deref = v => (v && v.__ref ? source.get(v.__ref) : (v && typeof v === 'object' ? v : null));
      let tw = rootRec;
      for (let i = 0; i < 4 && tw; i++) {
        if (tw.__typename === 'Tweet' || tw.core || tw.legacy) break;
        tw = deref(tw.result) || deref(tw.tweet);
      }
      if (!tw) return 'unknown';
      const ur = deref(deref(tw.core)?.user_results);
      const u = deref(ur?.result);
      const user = u?.__typename === 'User' ? u : deref(u?.user);
      if (!user) return 'unknown';
      const screenName = deref(user.core)?.screen_name || deref(user.legacy)?.screen_name || user.screen_name || '';
      if (expectedAuthor && screenName && screenName.toLowerCase() !== expectedAuthor.toLowerCase()) {
        return 'unknown';
      }
      const rel = deref(user.relationship_perspectives);
      if (typeof rel?.following === 'boolean') return rel.following ? 'following' : 'not-following';
      const leg = deref(user.legacy);
      if (typeof leg?.following === 'boolean') return leg.following ? 'following' : 'not-following';
      return 'unknown';
    },

    _readFollowFromRedux(tweetId, expectedAuthor = '') {
      const st = XStore._reduxStore?.getState?.();
      const tweet = st?.entities?.tweets?.entities?.[tweetId];
      const uid = tweet?.user_id_str || tweet?.user;
      const user = uid ? st?.entities?.users?.entities?.[uid] : null;
      if (!user) return 'unknown';
      if (expectedAuthor && user.screen_name && user.screen_name.toLowerCase() !== expectedAuthor.toLowerCase()) {
        return 'unknown';
      }
      if (typeof user.following === 'boolean') return user.following ? 'following' : 'not-following';
      return 'unknown';
    },

    /**
     * 优先直接从 X 内存（Relay / Redux Store）读取作者关注状态，免开关下拉菜单以大幅降低 CPU 与闪烁
     */
    readFollowStatus(tweetId, expectedAuthor = '') {
      try {
        XStore._locateStores();
        for (const env of XStore._relayEnvs) {
          const res = XStore._readFollowFromRelayEnv(env, tweetId, expectedAuthor);
          if (res !== 'unknown') return res;
        }
        if (XStore._reduxStore) {
          return XStore._readFollowFromRedux(tweetId, expectedAuthor);
        }
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
  };

  // =========================================================================
  // 5. 健壮双份冗余 ACID 存储层 (Store) —— 兼容 v1.5/v2.x 全部历史数据
  // =========================================================================
  const Store = {
    _preImportCache: new Map(),
    _commitsSinceBackup: new Map(),
    _pendingCommitTimer: null,
    _pendingCommitArgs: null,

    keyPrimary(scope) {
      return `xla-v${CONFIG.VERSION}-${scope}`;
    },

    keyBackup(scope) {
      return `xla-v${CONFIG.VERSION}-${scope}-bak`;
    },

    keyRev(scope) {
      return `xla-v${CONFIG.VERSION}-${scope}-rev`;
    },

    keyPreImport(scope) {
      return `xla-v${CONFIG.VERSION}-${scope}-preimport`;
    },

    keyOrigCache(owner) {
      return `xla-v${CONFIG.VERSION}-${owner.toLowerCase()}-origcache`;
    },

    createEmpty() {
      return {
        version: CONFIG.VERSION,
        rev: 0,
        records: {},
        unlikeTimes: [],
        recentUnliked: [],
        archive: null,
        lastRun: null,
        prefs: {
          autoUnlike: true,
          includeQuoted: true,
          includeReposts: false,
          includeMissingUpgrade: false,
          confirmManualUnlike: false,
          batchLimit: CONFIG.BATCH_LIMIT,
        },
      };
    },

    computeChecksum(state) {
      const keys = Object.keys(state.records || {}).sort();
      const parts = [`v${state.version}|r${state.rev || 0}|u${(state.unlikeTimes || []).length}`];
      for (const k of keys) {
        const rec = state.records[k];
        if (!rec) continue;
        parts.push(`${k}:${rec.done ? 1 : 0}:${rec.files?.length || 0}:${rec.outcome || ''}`);
      }
      return Utils.fnv1a(parts.join(';'));
    },

    sanitizeFile(f) {
      if (!f || typeof f !== 'object') return null;
      const addr = f.downloadedURL || f.url;
      const parsed = MediaURL.parse(addr);
      if (!parsed) return null;
      const clean = {
        index: Number.isInteger(f.index) && f.index > 0 ? f.index : 1,
        url: MediaURL.originalPreferred(addr) || addr,
        downloadedURL: f.downloadedURL || f.url,
        file: MediaURL.fileName(addr),
        completedAt: typeof f.completedAt === 'string' ? f.completedAt : undefined,
      };
      if (f.quoted) clean.quoted = true;
      if (f.localExisting) clean.localExisting = true;
      if (Number.isInteger(f.width) && f.width > 0) clean.width = f.width;
      if (Number.isInteger(f.height) && f.height > 0) clean.height = f.height;
      if (Number.isFinite(f.bytes) && f.bytes > 0) clean.bytes = f.bytes;
      if (f.origVerified === true && !f.localExisting) clean.origVerified = true;
      return clean;
    },

    compactRecord(rec) {
      if (!rec || !rec.done || rec.missing || Store.pendingCheck(rec)) return false;
      if (!rec.mediaSnapshot) return false;
      // 保留关键标量统计，释放已完成记录的巨型 mediaSnapshot（6000+ 条可省 ~3.5MB × 2）
      if (rec.mediaSnapshot.hasVideo) rec.hasVideo = true;
      if (rec.mediaSnapshot.hasQuotedVideo) rec.hasQuotedVideo = true;
      if (Number.isInteger(rec.mediaSnapshot.photoSlots)) rec.photoSlots = rec.mediaSnapshot.photoSlots;
      delete rec.mediaSnapshot;
      return true;
    },

    sanitizeRecord(id, raw) {
      if (!raw || typeof raw !== 'object' || !/^\d+$/.test(String(id))) return null;
      const parsedUrl = Utils.statusURL(raw.url || '');
      const author = String(raw.author || parsedUrl?.author || 'unknown');
      const url = parsedUrl?.id === String(id) ? parsedUrl.url : `https://x.com/${author}/status/${id}`;
      const files = [];
      const seen = new Set();
      if (Array.isArray(raw.files)) {
        for (const item of raw.files) {
          const clean = Store.sanitizeFile(item);
          if (!clean) continue;
          const mid = MediaURL.mediaId(clean.url);
          if (seen.has(mid)) continue;
          seen.add(mid);
          files.push(clean);
        }
      }
      const rec = {
        ...raw,
        id: String(id),
        author,
        authorName: typeof raw.authorName === 'string' ? raw.authorName : '',
        url,
        firstSeen: typeof raw.firstSeen === 'string' ? raw.firstSeen : new Date().toISOString(),
        files,
        done: Boolean(raw.done),
        counted: Boolean(raw.counted),
        outcome: typeof raw.outcome === 'string' && raw.outcome ? raw.outcome : '待处理',
      };
      delete rec._actTs;
      Store.compactRecord(rec);
      return rec;
    },

    sanitizeState(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const out = Store.createEmpty();
      out.rev = Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
      out.savedAt = typeof raw.savedAt === 'string' ? raw.savedAt : undefined;
      out.lastPostAt = Number.isFinite(raw.lastPostAt) ? raw.lastPostAt : 0;
      out.archive = raw.archive && typeof raw.archive === 'object' ? raw.archive : null;
      out.lastRun = raw.lastRun && typeof raw.lastRun === 'object' ? raw.lastRun : null;
      out.unlikeTimes = Array.isArray(raw.unlikeTimes)
        ? [...new Set(raw.unlikeTimes.filter(t => Number.isFinite(t) && t > 0))].sort((a, b) => a - b)
        : [];
      out.recentUnliked = Array.isArray(raw.recentUnliked)
        ? raw.recentUnliked
            .filter(x => x && /^\d+$/.test(String(x.id)) && typeof x.url === 'string')
            .slice(0, CONFIG.RECENT_UNLIKED_MAX)
        : [];
      const rawLimit = Number(raw.prefs?.batchLimit);
      out.prefs = {
        autoUnlike: typeof raw.prefs?.autoUnlike === 'boolean' ? raw.prefs.autoUnlike : true,
        includeQuoted: typeof raw.prefs?.includeQuoted === 'boolean' ? raw.prefs.includeQuoted : true,
        includeReposts: Boolean(raw.prefs?.includeReposts),
        includeMissingUpgrade: Boolean(raw.prefs?.includeMissingUpgrade),
        confirmManualUnlike: Boolean(raw.prefs?.confirmManualUnlike),
        batchLimit: Number.isFinite(rawLimit)
          ? Math.max(CONFIG.BATCH_LIMIT_MIN, Math.min(CONFIG.BATCH_LIMIT_MAX, Math.round(rawLimit)))
          : CONFIG.BATCH_LIMIT,
      };
      if (raw.records && typeof raw.records === 'object') {
        for (const [id, rec] of Object.entries(raw.records)) {
          const clean = Store.sanitizeRecord(id, rec);
          if (clean) out.records[id] = clean;
        }
      }
      return out;
    },

    validateStored(raw) {
      if (!raw || typeof raw !== 'object' || typeof raw.records !== 'object') return false;
      if (typeof raw._checksum === 'string') {
        return raw._checksum === Store.computeChecksum(raw);
      }
      return true;
    },

    load(scope) {
      Store._preImportCache.delete(scope);
      const primary = GM_getValue(Store.keyPrimary(scope), null);
      if (Store.validateStored(primary)) {
        const clean = Store.sanitizeState(primary);
        if (clean) return { state: clean, recoveredFromBackup: false };
      }
      const backup = GM_getValue(Store.keyBackup(scope), null);
      if (Store.validateStored(backup)) {
        const clean = Store.sanitizeState(backup);
        if (clean) return { state: clean, recoveredFromBackup: true };
      }
      return { state: Store.createEmpty(), recoveredFromBackup: false };
    },

    touchRecord(record) {
      const now = Date.now();
      record.updatedAt = new Date(now).toISOString();
      record._actTs = now;
      Store.compactRecord(record);
    },

    activityTime(record) {
      if (typeof record._actTs === 'number') return record._actTs;
      const explicit = Math.max(
        ...[
          record.updatedAt,
          record.lastFollowRecheckAt,
          record.lastVisit,
          record.lastErrorAt,
          record.files?.at(-1)?.completedAt,
        ].map(v => Date.parse(v || '') || 0)
      );
      const ts = explicit || (Date.parse(record.firstSeen || '') || 0);
      record._actTs = ts;
      return ts;
    },

    mergeRecord(base, incoming) {
      if (!base) return incoming;
      if (!incoming) return base;

      const byMid = new Map();
      for (const f of [...(base.files || []), ...(incoming.files || [])]) {
        const clean = Store.sanitizeFile(f);
        if (!clean) continue;
        const mid = MediaURL.mediaId(clean.url);
        const prev = byMid.get(mid);
        if (!prev) {
          byMid.set(mid, clean);
        } else {
          const prevOrig = Boolean(prev.origVerified);
          const curOrig = Boolean(clean.origVerified);
          const prevPx = (prev.width || 0) * (prev.height || 0);
          const curPx = (clean.width || 0) * (clean.height || 0);
          if ((!prevOrig && curOrig) || curPx > prevPx) {
            byMid.set(mid, { ...prev, ...clean });
          }
        }
      }

      const baseTime = Store.activityTime(base);
      const incTime = Store.activityTime(incoming);
      const incomingNewer = incTime > baseTime || (incTime === baseTime && Boolean(incoming.done) && !base.done);
      const preferred = incomingNewer ? incoming : base;
      const fallback = incomingNewer ? base : incoming;

      const merged = {
        ...fallback,
        ...preferred,
        authorName: preferred.authorName || fallback.authorName || '',
        files: [...byMid.values()],
        done: Boolean(preferred.done),
        outcome: preferred.outcome,
        counted: Boolean(base.counted || incoming.counted),
        mediaSnapshot: preferred.mediaSnapshot || fallback.mediaSnapshot,
      };
      delete merged._actTs;
      Store.compactRecord(merged);
      return merged;
    },

    scheduleCommit(scope, state, opts = {}) {
      if (!scope || !state) return;
      if (Store._pendingCommitArgs && Store._pendingCommitArgs.scope !== scope) {
        Store.flushCommit();
      }
      const prevOpts = Store._pendingCommitArgs?.opts || {};
      Store._pendingCommitArgs = {
        scope,
        state,
        opts: {
          forceOverwrite: Boolean(prevOpts.forceOverwrite || opts.forceOverwrite),
          clearPreImport: Boolean(prevOpts.clearPreImport || opts.clearPreImport),
          syncBackup: Boolean(prevOpts.syncBackup || opts.syncBackup),
        },
      };
      if (Store._pendingCommitTimer) return;
      Store._pendingCommitTimer = BgTimer.setTimeout(() => {
        Store.flushCommit();
      }, CONFIG.COMMIT_DEBOUNCE_MS);
    },

    flushCommit() {
      if (Store._pendingCommitTimer) {
        BgTimer.clearTimeout(Store._pendingCommitTimer);
        Store._pendingCommitTimer = null;
      }
      const args = Store._pendingCommitArgs;
      Store._pendingCommitArgs = null;
      if (args) {
        Store.commit(args.scope, args.state, { ...args.opts, syncBackup: true });
      }
    },

    commit(scope, state, { forceOverwrite = false, clearPreImport = false, syncBackup = true } = {}) {
      if (!scope || !state) return;
      if (Store._pendingCommitTimer && Store._pendingCommitArgs?.scope === scope) {
        BgTimer.clearTimeout(Store._pendingCommitTimer);
        Store._pendingCommitTimer = null;
        Store._pendingCommitArgs = null;
      }

      // 轻量 rev 检查：平时仅读 1 个整数，避免每次 commit 同步反序列化 10MB 主库
      const diskRev = Number(GM_getValue(Store.keyRev(scope), 0)) || 0;
      if (diskRev > (state.rev || 0)) {
        const onDisk = GM_getValue(Store.keyPrimary(scope), null);
        if (Store.validateStored(onDisk) && Number.isInteger(onDisk.rev) && onDisk.rev > (state.rev || 0)) {
          if (!forceOverwrite) {
            const diskClean = Store.sanitizeState(onDisk);
            if (diskClean) {
              for (const [id, rec] of Object.entries(diskClean.records)) {
                state.records[id] = Store.mergeRecord(rec, state.records[id]);
              }
              state.unlikeTimes = [...new Set([...diskClean.unlikeTimes, ...(state.unlikeTimes || [])])].sort((a, b) => a - b);
            }
          }
          state.rev = onDisk.rev;
        }
      }

      state.rev = (state.rev || 0) + 1;
      state.savedAt = new Date().toISOString();

      // 序列化前清理内存缓存字段 _actTs（不改变 state.records 引用，仅建浅拷贝）
      const cleanRecords = {};
      for (const [id, rec] of Object.entries(state.records || {})) {
        Store.compactRecord(rec);
        if ('_actTs' in rec) {
          const { _actTs, ...rest } = rec;
          cleanRecords[id] = rest;
        } else {
          cleanRecords[id] = rec;
        }
      }
      const payload = { ...state, records: cleanRecords, _checksum: Store.computeChecksum(state) };

      GM_setValue(Store.keyPrimary(scope), payload);
      GM_setValue(Store.keyRev(scope), payload.rev);

      const sinceBak = (Store._commitsSinceBackup.get(scope) || 0) + 1;
      if (syncBackup || sinceBak >= CONFIG.BACKUP_EVERY_N_COMMITS) {
        GM_setValue(Store.keyBackup(scope), payload);
        Store._commitsSinceBackup.set(scope, 0);
      } else {
        Store._commitsSinceBackup.set(scope, sinceBak);
      }

      if (clearPreImport) {
        GM_setValue(Store.keyPreImport(scope), null);
        Store._preImportCache.set(scope, null);
      }
    },

    loadOrigCache(owner) {
      const raw = GM_getValue(Store.keyOrigCache(owner), null);
      return raw && typeof raw === 'object' ? raw : {};
    },

    saveOrigCache(owner, cache) {
      if (!owner || !cache) return;
      GM_setValue(Store.keyOrigCache(owner), cache);
    },

    getPreImportInfo(scope) {
      if (Store._preImportCache.has(scope)) return Store._preImportCache.get(scope);
      const raw = GM_getValue(Store.keyPreImport(scope), null);
      const info = Store.validateStored(raw)
        ? { savedAt: raw.savedAt || '', count: Object.keys(raw.records || {}).length }
        : null;
      Store._preImportCache.set(scope, info);
      return info;
    },

    rollbackLastImport(scope) {
      const snap = GM_getValue(Store.keyPreImport(scope), null);
      if (!Store.validateStored(snap)) throw new Error('没有可撤销的导入快照');
      const restored = Store.sanitizeState(snap);
      if (!restored) throw new Error('导入快照已损坏');
      Store.commit(scope, restored, { forceOverwrite: true, clearPreImport: true, syncBackup: true });
      return restored;
    },

    scanPassiveProfileCaches(owner) {
      if (typeof GM_listValues !== 'function' || !owner) return { keys: [], profiles: 0, approxBytes: 0 };
      const prefix = `xla-v${CONFIG.VERSION}-${owner.toLowerCase()}-profile-`;
      const allKeys = GM_listValues();
      const baseScopes = new Set();
      for (const k of allKeys) {
        if (!k.startsWith(prefix)) continue;
        if (k.endsWith('-bak') || k.endsWith('-preimport') || k.endsWith('-rev')) continue;
        baseScopes.add(k);
      }
      const removableKeys = [];
      let removableProfiles = 0;
      let approxBytes = 0;
      for (const baseKey of baseScopes) {
        const val = GM_getValue(baseKey, null);
        const recs = val && typeof val === 'object' && val.records ? Object.values(val.records) : [];
        const hasActivity = recs.some(r => r && (r.done || (r.files && r.files.length > 0)));
        if (hasActivity) continue;
        removableProfiles++;
        for (const suffix of ['', '-bak', '-preimport', '-rev']) {
          const full = baseKey + suffix;
          if (allKeys.includes(full)) {
            removableKeys.push(full);
            try { approxBytes += JSON.stringify(GM_getValue(full, null) || '').length; } catch {}
          }
        }
      }
      return { keys: removableKeys, profiles: removableProfiles, approxBytes };
    },

    deleteStorageKeys(keys) {
      if (typeof GM_deleteValue !== 'function') return 0;
      let removed = 0;
      for (const k of keys) {
        try { GM_deleteValue(k); removed++; } catch {}
      }
      return removed;
    },

    pendingCheck(record) {
      return record.outcome === '取消点赞待核实';
    },

    hasIssue(record) {
      return Boolean(record.missing || (record.lastError && !record.done) || Store.pendingCheck(record));
    },

    operated(record) {
      return Boolean(
        record.lastVisit ||
        record.done ||
        record.files?.length ||
        record.lastError ||
        Store.pendingCheck(record)
      );
    },

    completedImage(record, img) {
      return Boolean(record.files?.some(f => MediaURL.same(f.url || f.downloadedURL, img.url)));
    },

    expectedImageCount(record, includeQuoted = true) {
      const snap = record.mediaSnapshot;
      if (snap && Array.isArray(snap.images)) {
        const own = Math.max(snap.images.length, snap.hasVideo ? 0 : (snap.photoSlots || 0));
        const quoted = includeQuoted && Array.isArray(snap.quotedImages) ? snap.quotedImages.length : 0;
        return Math.max(record.files?.length || 0, own + quoted);
      }
      return record.files?.length || 0;
    },

    normalizeImageList(list) {
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const img of list) {
        if (!img || !MediaURL.parse(img.url) || !Number.isInteger(img.index) || img.index < 1) continue;
        const origUrl = MediaURL.originalPreferred(img.url);
        const sources = [...new Set([img.url, ...(Array.isArray(img.sources) ? img.sources : [])]
          .filter(s => MediaURL.parse(s) && MediaURL.same(s, origUrl)))];
        out.push({
          index: img.index,
          url: origUrl,
          sources,
          file: MediaURL.fileName(origUrl),
          quoted: Boolean(img.quoted),
        });
      }
      return out;
    },

    savedPost(record) {
      const p = record.mediaSnapshot;
      if (
        !p ||
        p.id !== record.id ||
        Utils.statusURL(p.url)?.id !== record.id ||
        !Array.isArray(p.images) ||
        p.images.length > 100 ||
        typeof p.hasVideo !== 'boolean' ||
        typeof p.incomplete !== 'boolean' ||
        !Number.isInteger(p.photoSlots)
      ) {
        return null;
      }
      const images = Store.normalizeImageList(p.images);
      if (images.length !== p.images.length) return null;
      const quotedImages = Store.normalizeImageList(p.quotedImages || []);
      // 兼容旧版混合贴快照：视频会占用媒体槽位，导致 maxPhotoIndex > 静态图数而被误标为 incomplete: true
      const normalizedIncomplete = Boolean(p.incomplete && !p.hasVideo);
      const normalizedSlots = p.hasVideo ? Math.max(images.length, 0) : p.photoSlots;
      return {
        ...p,
        author: record.author,
        url: record.url,
        images,
        quotedImages,
        photoSlots: normalizedSlots,
        incomplete: normalizedIncomplete,
        hasQuotedVideo: Boolean(p.hasQuotedVideo),
        hasOwnSensitiveOverlay: Boolean(p.hasOwnSensitiveOverlay || p.hasSensitiveOverlay),
        hasQuotedSensitiveOverlay: Boolean(p.hasQuotedSensitiveOverlay),
        gridFallback: Boolean(p.gridFallback),
      };
    },

    snapshotReady(record) {
      const p = Store.savedPost(record);
      return Boolean(
        p &&
        !p.hasOwnSensitiveOverlay &&
        !p.hasQuotedSensitiveOverlay &&
        (p.unavailableMedia || !p.incomplete || p.hasVideo)
      );
    },

    rememberPost(record, post) {
      let changed = false;
      if (record.author !== post.author) { record.author = post.author; changed = true; }
      if (record.url !== post.url) { record.url = post.url; changed = true; }
      if (post.authorName && record.authorName !== post.authorName) { record.authorName = post.authorName; changed = true; }

      const old = Store.savedPost(record);
      if (old?.hasVideo && !post.hasVideo && old.images.length >= post.images.length) return changed;
      const oldTotal = old ? (old.images.length + (old.quotedImages?.length || 0)) : 0;
      const newTotal = post.images.length + (post.quotedImages?.length || 0);
      // 不允许低质量快照（如网格降级单图、图片变少、或未完整）覆盖已有完整快照
      if (
        old &&
        !old.incomplete &&
        !old.hasOwnSensitiveOverlay &&
        !old.hasQuotedSensitiveOverlay &&
        !old.gridFallback &&
        (post.gridFallback || post.incomplete || newTotal < oldTotal || (post.images.length < old.images.length && post.photoSlots <= old.photoSlots))
      ) {
        return changed;
      }

      const nextSnap = {
        id: post.id,
        author: post.author,
        url: post.url,
        authorName: post.authorName || '',
        images: post.images.map(img => ({ ...img, sources: [...(img.sources || [])] })),
        quotedImages: (post.quotedImages || []).map(img => ({ ...img, sources: [...(img.sources || [])] })),
        photoSlots: post.photoSlots,
        hasVideo: post.hasVideo,
        hasQuotedVideo: Boolean(post.hasQuotedVideo),
        videoEvidence: post.videoEvidence || [],
        unavailableMedia: Boolean(post.unavailableMedia),
        hasOwnSensitiveOverlay: Boolean(post.hasOwnSensitiveOverlay),
        hasQuotedSensitiveOverlay: Boolean(post.hasQuotedSensitiveOverlay),
        gridFallback: Boolean(post.gridFallback),
        incomplete: Boolean(post.incomplete),
      };
      if (JSON.stringify(record.mediaSnapshot) !== JSON.stringify(nextSnap)) {
        record.mediaSnapshot = nextSnap;
        changed = true;
      }
      return changed;
    },

    recordUnliked(state, item) {
      if (!state || !item?.id) return;
      state.recentUnliked = Array.isArray(state.recentUnliked) ? state.recentUnliked : [];
      const entry = {
        id: String(item.id),
        author: String(item.author || 'unknown'),
        authorName: String(item.authorName || ''),
        url: item.url || `https://x.com/${item.author || 'i'}/status/${item.id}`,
        imageLink: MediaURL.parse(item.imageLink) ? (MediaURL.originalPreferred(item.imageLink) || item.imageLink) : '',
        at: item.at || new Date().toISOString(),
        source: item.source === 'manual' ? 'manual' : 'auto',
      };
      state.recentUnliked = [
        entry,
        ...state.recentUnliked.filter(x => x.id !== entry.id),
      ].slice(0, CONFIG.RECENT_UNLIKED_MAX);
    },

    isUnlikedRecord(record) {
      return Boolean(record && (/取消点赞|已未点赞|手动取赞/.test(record.outcome || '') || record.unlikedAt));
    },

    queueLabel(record) {
      if (record.done) return '已处理';
      if (Store.pendingCheck(record)) return '待核实取消点赞';
      if (Store.snapshotReady(record)) return '已排队';
      return record.mediaSnapshot?.incomplete ? '待补组图' : '待扫描';
    },

    historyRows(records, view, batchIds, query = '') {
      const allowed = new Set(batchIds);
      const post = Utils.statusURL(query.trim());
      const terms = (post ? post.id : query)
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .map(t => t.replace(/^@/, ''));

      return records
        .map((r, index) => ({ r, index }))
        .filter(({ r }) => {
          if (terms.length) {
            return terms.every(t => [r.id, r.author, r.authorName || ''].some(s => s.toLowerCase().includes(t)));
          }
          if (view === 'all') return true;
          if (view === 'batch') return allowed.has(r.id);
          if (view === 'pending') return !r.done && !Store.pendingCheck(r);
          if (view === 'verify') return Store.pendingCheck(r);
          if (view === 'unliked') return Store.isUnlikedRecord(r);
          if (view === 'issues') return Store.hasIssue(r);
          return Store.operated(r);
        })
        .sort((a, b) => Store.activityTime(b.r) - Store.activityTime(a.r) || b.index - a.index)
        .map(item => item.r);
    },

    parseLikesArchiveCount(text) {
      const raw = text.replace(/^\uFEFF/, '').trim();
      const json = raw.startsWith('[') ? raw : raw.slice(raw.indexOf('=') + 1).trim().replace(/;\s*$/, '');
      const data = JSON.parse(json);
      if (!Array.isArray(data)) throw new Error('不是 X likes.js 数组文件');
      const ids = new Set();
      for (const row of data) {
        const id = String(row?.like?.tweetId || '');
        if (!/^\d+$/.test(id)) throw new Error('格式异常，请选择 X 导出的 like.js / likes.js');
        ids.add(id);
      }
      return ids.size;
    },

    exportFile(ctx, state, format) {
      const records = Object.values(state.records);
      const quote = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      const data =
        format === 'json'
          ? JSON.stringify({ account: ctx.owner, scope: ctx.storageScope, exportedAt: new Date().toISOString(), ...state }, null, 2)
          : '\uFEFF' +
            [
              ['原帖链接', '贴文号', '贴主', '关注状态', '处理情况', '图片文件名', '下载原图地址', '尺寸', '贴主显示名', '状态'],
              ...records.map(r => [
                r.url,
                r.id,
                '@' + r.author,
                r.follow || '未检查',
                r.outcome,
                r.files.map(f => f.file).join(' | '),
                r.files.map(f => f.downloadedURL || f.url).join(' | '),
                r.files.map(f => (f.width && f.height ? `${f.width}x${f.height}` : '')).filter(Boolean).join(' | '),
                /^[=+@-]/.test(r.authorName || '') ? "'" + r.authorName : r.authorName || '',
                Store.queueLabel(r),
              ]),
            ]
              .map(row => row.map(quote).join(','))
              .join('\r\n');

      const blob = new Blob([data], {
        type: format === 'json' ? 'application/json' : 'text/csv;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const prefix = ctx.kind === 'likes' ? `X_likes_${ctx.owner}` : `X_media_${ctx.target}`;
      a.download = `${prefix}_${Date.now()}.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },

    mergeImportedProgress(ctx, rawText) {
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error('JSON 解析失败，文件可能不完整');
      }
      if (!data || typeof data !== 'object' || !data.records || typeof data.records !== 'object') {
        throw new Error('不是有效的进度备份文件');
      }
      if (data.account && data.account.toLowerCase() !== ctx.owner.toLowerCase()) {
        throw new Error(`备份属于 @${data.account}，与当前登录账号 @${ctx.owner} 不符`);
      }
      if (data.version && data.version !== CONFIG.VERSION) {
        throw new Error(`不兼容的备份版本 (v${data.version})`);
      }
      if (data.scope && data.scope.toLowerCase() !== ctx.storageScope.toLowerCase()) {
        throw new Error(`该备份属于「${data.scope}」，不能直接导入当前页面（避免数据串库）`);
      }
      if (!data.scope && ctx.kind !== 'likes') {
        throw new Error('该旧版 JSON 是喜欢历史备份，请切到「喜欢历史」页再导入');
      }

      const latest = Store.load(ctx.storageScope).state;
      const preSnap = { ...latest, _checksum: Store.computeChecksum(latest) };
      GM_setValue(Store.keyPreImport(ctx.storageScope), preSnap);
      Store._preImportCache.delete(ctx.storageScope);

      let added = 0;
      let merged = 0;
      const nextRecords = { ...latest.records };
      for (const [id, rawRec] of Object.entries(data.records)) {
        const clean = Store.sanitizeRecord(id, rawRec);
        if (!clean) continue;
        if (!nextRecords[id]) {
          nextRecords[id] = clean;
          added++;
        } else {
          nextRecords[id] = Store.mergeRecord(nextRecords[id], clean);
          merged++;
        }
      }

      const nextState = {
        ...latest,
        records: nextRecords,
        unlikeTimes: [...new Set([...(data.unlikeTimes || []), ...(latest.unlikeTimes || [])])]
          .filter(t => Number.isFinite(t))
          .sort((a, b) => a - b),
        archive: latest.archive || data.archive || null,
        lastRun: latest.lastRun || data.lastRun || null,
      };
      return { nextState, added, merged };
    },
  };

  // =========================================================================
  // 6. DOM 扫描与媒体提取 (Scanner) —— 全面适配 2026-12 新版 X 与旧版 X
  // =========================================================================
  const Scanner = {
    primaryColumn() {
      return document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main') || document;
    },

    scopedArticles() {
      return [...Scanner.primaryColumn().querySelectorAll('article')]
        .filter(a => !a.parentElement?.closest('article'));
    },

    scopedMediaTiles() {
      return [...Scanner.primaryColumn().querySelectorAll('[role="listitem"]')]
        .filter(el => el.querySelector('a[href*="/status/"]') && !el.querySelector('article'));
    },

    isPromotedArticle(article) {
      if (article.querySelector('[data-testid="placementTracking"]')) return true;
      for (const s of article.querySelectorAll('span')) {
        if (s.closest('article') !== article) continue;
        const t = s.textContent.trim();
        if (/^(广告|廣告|Promoted|Ad|プロモーション)$/i.test(t) && !s.closest('[data-testid="tweetText"]')) {
          return true;
        }
      }
      return false;
    },

    findQuoteContainers(article, outerId) {
      const containers = new Set();
      // 新版 X 引用帖使用嵌套 <article>
      for (const el of article.querySelectorAll('article')) containers.add(el);
      // 旧版 X 引用帖使用 quoteTweet 或 div[role="link"]
      for (const el of article.querySelectorAll('[data-testid="quoteTweet"]')) containers.add(el);
      for (const el of article.querySelectorAll('div[role="link"]')) {
        if (el.closest('article') !== article) continue;
        if (el.closest('[data-testid="User-Name"]')) continue;
        const hasNestedHeader = Boolean(el.querySelector('[data-testid="User-Name"], [data-testid="Tweet-User-Avatar"], time'));
        const hasForeignStatus = [...el.querySelectorAll('a[href*="/status/"]')].some(a => {
          const p = Utils.statusURL(a.href);
          return p && outerId && p.id !== outerId;
        });
        if (hasNestedHeader || hasForeignStatus) containers.add(el);
      }
      return [...containers];
    },

    isInsideQuote(node, quoteContainers) {
      return quoteContainers.some(q => q.contains(node));
    },

    /**
     * 兼容新版 X（无 <time> 标签）与旧版 X（<time> 在 <a> 内）提取外层原帖状态链接
     */
    outerPostOf(article) {
      // 1) 旧版 <time>
      const time = article.querySelector('time');
      if (time && time.closest('article') === article) {
        const p = Utils.statusURL(time.closest('a[href]')?.href || '');
        if (p) return p;
      }
      // 2) 新版：外层直属（不在嵌套引用 <article> 内）的精确 /<user>/status/<id> 链接
      const directLinks = [...article.querySelectorAll('a[href*="/status/"]')].filter(a => a.closest('article') === article);
      for (const a of directLinks) {
        if (Utils.isExactStatusPermalink(a.href)) {
          const p = Utils.statusURL(a.href);
          if (p) return p;
        }
      }
      // 3) 兜底：首个外层 /status/ 链接
      for (const a of directLinks) {
        const p = Utils.statusURL(a.href);
        if (p) return p;
      }
      return null;
    },

    tweetIdOf(article) {
      return Scanner.outerPostOf(article)?.id || null;
    },

    findArticle(id) {
      return Scanner.scopedArticles().find(a => Scanner.tweetIdOf(a) === id) || null;
    },

    /**
     * 兼容新版 X（aria-pressed + aria-label）与旧版 X（data-testid="unlike"/"like"）查找点赞按钮
     */
    findLikeButton(article) {
      const legacyUnlike = article.querySelector('[data-testid="unlike"]');
      if (legacyUnlike && legacyUnlike.closest('article') === article) {
        return { button: legacyUnlike, liked: true };
      }
      const legacyLike = article.querySelector('[data-testid="like"]');
      if (legacyLike && legacyLike.closest('article') === article) {
        return { button: legacyLike, liked: false };
      }
      for (const btn of article.querySelectorAll('button[aria-pressed]')) {
        if (btn.closest('article') !== article) continue;
        const label = btn.getAttribute('aria-label') || '';
        if (/点赞|點讚|喜欢|喜歡|like|いいね|마음에/i.test(label)) {
          return { button: btn, liked: btn.getAttribute('aria-pressed') === 'true' };
        }
      }
      return { button: null, liked: false };
    },

    /**
     * 兼容新版 X（button[aria-label="更多"][aria-expanded]）与旧版 X（[data-testid="caret"]）
     */
    findMoreButton(article) {
      const legacy = article.querySelector('[data-testid="caret"]');
      if (legacy && legacy.closest('article') === article) return legacy;
      for (const btn of article.querySelectorAll('button[aria-expanded], button[aria-haspopup]')) {
        if (btn.closest('article') !== article) continue;
        const label = (btn.getAttribute('aria-label') || '').trim();
        if (/^(更多|more|もっと見る|더 보기)$/i.test(label)) return btn;
      }
      return null;
    },

    findAuthorDisplayName(article, author) {
      const legacy = article.querySelector('[data-testid="User-Name"] a[href]')?.textContent.trim();
      if (legacy) return legacy;
      const targetPath = `/${author.toLowerCase()}`;
      for (const a of article.querySelectorAll('a[href]')) {
        if (a.closest('article') !== article) continue;
        const href = (a.getAttribute('href') || '').toLowerCase();
        if (href !== targetPath) continue;
        const text = a.textContent.trim();
        if (text && !text.startsWith('@')) return text;
      }
      return '';
    },

    isVideoContainer(node) {
      return Boolean(
        node.closest('video,[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="previewInterstitial"]') ||
        node.querySelector?.('video,[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="playButton"],[data-testid="previewInterstitial"]')
      );
    },

    collectMediaUrlsFromElement(el) {
      const raw = [];
      for (const img of el.querySelectorAll('img')) {
        const alt = (img.getAttribute('alt') || '').trim();
        if (/^(嵌入式(?:视频|視頻|影片)|embedded video)$/i.test(alt)) continue;
        raw.push(img.currentSrc, img.getAttribute('src'));
        const srcset = img.getAttribute('srcset') || '';
        for (const part of srcset.split(',')) {
          const addr = part.trim().split(/\s+/)[0];
          if (addr) raw.push(addr);
        }
      }
      for (const node of el.querySelectorAll('[style*="background-image"]')) {
        const m = node.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
        if (m) raw.push(m[1]);
      }
      return [...new Set(raw.map(MediaURL.pageImage).filter(Boolean))];
    },

    detectVideoInScope(nodes) {
      const evidence = new Set();
      for (const node of nodes) {
        if (
          node.matches(
            'video,[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="playButton"],[data-testid="previewInterstitial"],a[href*="/video/"]'
          )
        ) {
          evidence.add('video-element');
          continue;
        }
        const label = (node.getAttribute('aria-label') || node.getAttribute('alt') || '').trim();
        if (/^(嵌入式(?:视频|視頻|影片)|embedded video|播放此视频|播放视频|play video|再生)$/i.test(label)) {
          evidence.add('video-label');
          continue;
        }
        const addrs = [
          node.getAttribute('src'),
          node.getAttribute('srcset'),
          node.getAttribute('poster'),
          node.style?.backgroundImage,
        ]
          .filter(Boolean)
          .join(' ');
        if (/https:\/\/pbs\.twimg\.com\/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//i.test(addrs)) {
          evidence.add('video-thumb');
        }
      }
      return [...evidence];
    },

    findSensitiveRevealButtons(article, quoteContainers, scope = 'all') {
      const buttons = [];
      for (const btn of article.querySelectorAll('button, [role="button"]')) {
        const inQuote = Scanner.isInsideQuote(btn, quoteContainers);
        if (scope === 'own' && inQuote) continue;
        if (scope === 'quoted' && !inQuote) continue;
        if (btn.closest('[data-testid="tweetText"], [data-testid="User-Name"], [role="group"]')) continue;
        if (btn.classList?.contains('x-engagement-button')) continue;
        const text = btn.textContent.trim();
        if (!/^(显示|查看|显示媒体|顯示|檢視|顯示媒體|show|view|show media|表示|表示する)$/i.test(text)) continue;
        if (/翻译|翻譯|原文|translate|original/i.test((btn.getAttribute('aria-label') || '') + ' ' + text)) continue;
        const container = btn.closest('[data-testid="tweetPhoto"]') || btn.parentElement?.parentElement;
        const contextText = container?.textContent || '';
        const looksSensitive =
          Boolean(btn.closest('[data-testid="tweetPhoto"]')) ||
          /敏感|内容警告|內容警告|成人|裸露|暴力|可能包含|sensitive|content warning|nudity|adult|graphic|センシティブ/i.test(contextText);
        if (looksSensitive) buttons.push(btn);
      }
      return buttons;
    },

    extractTweet(article) {
      if (Scanner.isPromotedArticle(article)) return null;
      const post = Scanner.outerPostOf(article);
      if (!post) return null;

      const quoteContainers = Scanner.findQuoteContainers(article, post.id);
      const ownMap = new Map();
      const quotedMap = new Map();
      const seenOwnIds = new Set();
      const seenQuotedIds = new Set();
      const ownPhotoIndices = new Set();
      let maxPhotoIndex = 0;
      let barePhotoLinks = 0;
      const nextOwnKey = () => (ownMap.size ? Math.max(...ownMap.keys()) + 1 : 1);

      // 1) 标准 a[href*="/photo/"]（兼容新版 X 多达 17+ 图轮播与引用帖嵌套 <article>）
      for (const a of article.querySelectorAll('a[href*="/photo/"]')) {
        const p = Utils.statusURL(a.href);
        if (!p) continue;
        const index = Number(new URL(a.href).pathname.match(/\/photo\/(\d+)/)?.[1]);
        if (!index) continue;

        const isQuoted = p.id !== post.id || Scanner.isInsideQuote(a, quoteContainers);
        if (
          !isQuoted &&
          !a.querySelector('img,[data-testid="tweetPhoto"],[style*="background-image"]') &&
          /pic\.(?:x|twitter)\.com\//i.test(a.textContent)
        ) {
          barePhotoLinks++;
          continue;
        }

        if (!isQuoted) {
          ownPhotoIndices.add(index);
          maxPhotoIndex = Math.max(maxPhotoIndex, index);
        }
        const sources = Scanner.collectMediaUrlsFromElement(a);
        const rawFirst = sources[0];
        if (!rawFirst) continue;

        const origUrl = MediaURL.originalPreferred(rawFirst);
        const mid = MediaURL.mediaId(origUrl);
        const item = {
          index,
          url: origUrl,
          sources: sources.filter(s => MediaURL.same(s, origUrl)),
          file: MediaURL.fileName(origUrl),
          quoted: isQuoted,
        };

        if (isQuoted) {
          if (!seenQuotedIds.has(mid)) {
            seenQuotedIds.add(mid);
            quotedMap.set(`${p.id}-${index}`, item);
          }
        } else if (!seenOwnIds.has(mid)) {
          seenOwnIds.add(mid);
          ownMap.set(ownMap.has(index) ? nextOwnKey() : index, item);
        }
      }

      // 2) 兜底扫描非 <a> 包裹的 pbs.twimg.com/media/ 图片（新版/旧版敏感遮罩模糊图等）
      for (const img of article.querySelectorAll('img[src*="pbs.twimg.com/media/"]')) {
        if (Scanner.isVideoContainer(img)) continue;
        const alt = (img.getAttribute('alt') || '').trim();
        if (/^(嵌入式(?:视频|視頻|影片)|embedded video)$/i.test(alt)) continue;
        const raw = MediaURL.pageImage(img.currentSrc || img.getAttribute('src') || '');
        if (!raw) continue;
        const origUrl = MediaURL.originalPreferred(raw);
        const mid = MediaURL.mediaId(origUrl);
        const isQuoted = Scanner.isInsideQuote(img, quoteContainers);

        if (isQuoted) {
          if (seenQuotedIds.has(mid) || seenOwnIds.has(mid)) continue;
          seenQuotedIds.add(mid);
          const idx = quotedMap.size + 1;
          quotedMap.set(`img-${idx}`, { index: idx, url: origUrl, sources: [raw], file: MediaURL.fileName(origUrl), quoted: true });
        } else {
          if (seenOwnIds.has(mid)) continue;
          seenOwnIds.add(mid);
          const k = nextOwnKey();
          ownMap.set(k, { index: k, url: origUrl, sources: [raw], file: MediaURL.fileName(origUrl), quoted: false });
        }
      }

      // 3) 融合 X 内存 Relay / Redux Store（补全未渲染轮播图、混合贴图片及引用图）
      const storeMedia = XStore.readTweetMedia(post.id);
      if (storeMedia) {
        for (const p of storeMedia.ownPhotos) {
          const mid = MediaURL.mediaId(p.url);
          if (!seenOwnIds.has(mid)) {
            seenOwnIds.add(mid);
            ownMap.set(nextOwnKey(), p);
          }
        }
        for (const p of storeMedia.quotedPhotos) {
          const mid = MediaURL.mediaId(p.url);
          if (!seenQuotedIds.has(mid) && !seenOwnIds.has(mid)) {
            seenQuotedIds.add(mid);
            quotedMap.set(`store-${quotedMap.size}`, p);
          }
        }
      }

      // 4) 视频与敏感遮罩
      const mediaNodes = [
        ...article.querySelectorAll(
          'video,[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="playButton"],[data-testid="previewInterstitial"],a[href*="/video/"],img,[aria-label],[style*="background-image"]'
        ),
      ];
      const ownVideo = Scanner.detectVideoInScope(mediaNodes.filter(n => !Scanner.isInsideQuote(n, quoteContainers)));
      const quotedVideo = Scanner.detectVideoInScope(mediaNodes.filter(n => Scanner.isInsideQuote(n, quoteContainers)));
      const hasVideo = ownVideo.length > 0 || Boolean(storeMedia?.ownHasVideo);
      const hasQuotedVideo = quotedVideo.length > 0 || Boolean(storeMedia?.quotedHasVideo);

      const ownSensBtns = Scanner.findSensitiveRevealButtons(article, quoteContainers, 'own');
      const quotedSensBtns = Scanner.findSensitiveRevealButtons(article, quoteContainers, 'quoted');

      const ownImages = [...ownMap.values()]
        .sort((a, b) => a.index - b.index)
        .map((img, i) => ({ ...img, index: i + 1 }));
      const quotedImages = [...quotedMap.values()].map((img, i) => ({ ...img, index: ownImages.length + i + 1 }));

      const domSlotCount = ownPhotoIndices.size;
      const storeAuthoritative = Boolean(storeMedia && storeMedia.ownPhotos.length > 0 && ownImages.length >= storeMedia.ownPhotos.length);
      const expectedOwnSlots = hasVideo
        ? Math.max(domSlotCount, ownImages.length)
        : Math.max(maxPhotoIndex, domSlotCount, ownImages.length);
      // 混合贴（含视频）中视频会占槽位，只要当前拿到的静态图数量不少于 DOM 静态图槽位即视为完整
      const incomplete = storeAuthoritative
        ? false
        : (hasVideo ? (domSlotCount > ownImages.length) : (expectedOwnSlots > ownImages.length));
      const authorName = Scanner.findAuthorDisplayName(article, post.author);
      const likeState = Scanner.findLikeButton(article);

      return {
        ...post,
        authorName,
        images: ownImages,
        quotedImages,
        photoSlots: expectedOwnSlots,
        hasVideo,
        hasQuotedVideo,
        videoEvidence: ownVideo,
        hasOwnSensitiveOverlay: ownSensBtns.length > 0,
        hasQuotedSensitiveOverlay: quotedSensBtns.length > 0,
        unavailableMedia: barePhotoLinks > 0 && !expectedOwnSlots && !ownImages.length && !quotedImages.length && !hasVideo,
        incomplete,
        liked: likeState.liked,
      };
    },

    extractMediaTile(tile, targetUser) {
      const a = tile.querySelector('a[href*="/photo/"], a[href*="/video/"]') || tile.querySelector('a[href*="/status/"]');
      if (!a) return null;
      const post = Utils.statusURL(a.href);
      if (!post) return null;

      const storeMedia = XStore.readTweetMedia(post.id);
      const isVideoTile = /\/video\/\d+/.test(a.href);

      if (storeMedia && (storeMedia.ownPhotos.length > 0 || storeMedia.ownHasVideo)) {
        const ownImages = storeMedia.ownPhotos.map((img, i) => ({ ...img, index: i + 1 }));
        const quotedImages = storeMedia.quotedPhotos.map((img, i) => ({ ...img, index: ownImages.length + i + 1 }));
        return {
          ...post,
          authorName: targetUser || post.author,
          images: ownImages,
          quotedImages,
          photoSlots: ownImages.length,
          hasVideo: storeMedia.ownHasVideo || isVideoTile,
          hasQuotedVideo: storeMedia.quotedHasVideo,
          videoEvidence: storeMedia.ownHasVideo ? ['store-video'] : [],
          hasOwnSensitiveOverlay: false,
          hasQuotedSensitiveOverlay: false,
          unavailableMedia: false,
          incomplete: false,
          liked: false,
          fromGrid: true,
          gridFallback: false,
        };
      }

      const sources = Scanner.collectMediaUrlsFromElement(tile);
      const ownImages = sources.length
        ? [{
            index: 1,
            url: MediaURL.originalPreferred(sources[0]),
            sources,
            file: MediaURL.fileName(sources[0]),
            quoted: false,
          }]
        : [];
      const hasThumbVideo = [...tile.querySelectorAll('img')].some(i =>
        /(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)/i.test(i.src || '')
      );
      const hasMultiIcon = Boolean(tile.querySelector('svg[data-icon="icon-layers-fill"], svg[aria-label*="多张"], svg'));
      return {
        ...post,
        authorName: targetUser || post.author,
        images: ownImages,
        quotedImages: [],
        photoSlots: ownImages.length,
        hasVideo: isVideoTile || hasThumbVideo,
        hasQuotedVideo: false,
        videoEvidence: isVideoTile || hasThumbVideo ? ['grid-video'] : [],
        hasOwnSensitiveOverlay: false,
        hasQuotedSensitiveOverlay: false,
        unavailableMedia: false,
        incomplete: false,
        liked: false,
        fromGrid: true,
        gridFallback: hasMultiIcon || isVideoTile,
      };
    },

    hasLoadingSpinner() {
      return Boolean(Scanner.primaryColumn().querySelector('[role="progressbar"], svg.animate-spin'));
    },

    hasRetryPrompt() {
      const col = Scanner.primaryColumn();
      const btns = [...col.querySelectorAll('button, [role="button"]')].filter(b => b.getClientRects().length);
      return btns.some(b => /^(重试|再试一次|retry|try again)$/i.test(b.textContent.trim()));
    },

    checkPageGuard(ctx, ctrl, { allowAnyXPage = false } = {}) {
      if (ctrl?.stopped) throw new Error('已暂停，进度已保存');
      const nowCtx = PageContext.detect();
      if (!allowAnyXPage) {
        if (!nowCtx || nowCtx.routeKey !== ctx.routeKey) {
          throw new Error('页面或账号已切换，已自动停止');
        }
      } else if (PageContext.currentAccount().toLowerCase() !== ctx.owner.toLowerCase()) {
        throw new Error('登录账号已变化，已自动停止');
      }
      const alerts = [
        ...document.querySelectorAll('[role="alert"],[data-testid="error-detail"],[data-testid="emptyState"]'),
      ]
        .filter(el => el.getClientRects().length)
        .map(el => el.textContent)
        .join(' ');
      if (/rate.?limit|too many requests|unusual activity|captcha|请求过多|超过.*限制|操作过于频繁|验证.*身份|异常活动/i.test(alerts)) {
        throw new Error('检测到 X 提示限流或验证，已自动暂停保护账号');
      }
    },
  };

  // =========================================================================
  // 7. 运行控制与即时暂停 (RunController)
  // =========================================================================
  class RunController {
    constructor(ctx, { allowAnyXPage = false } = {}) {
      this.ctx = ctx;
      this.allowAnyXPage = allowAnyXPage;
      this.stopped = false;
      this.destroyed = false;
      this.activeTimers = new Set();
      this.activeXhr = null;
      this.lastCdnAt = 0;
      BgTimer.acquire();
    }

    abort() {
      this.stopped = true;
      for (const cancel of this.activeTimers) cancel();
      this.activeTimers.clear();
      try { this.activeXhr?.abort?.(); } catch {}
      this.activeXhr = null;
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const cancel of this.activeTimers) cancel();
      this.activeTimers.clear();
      this.activeXhr = null;
      BgTimer.release();
    }

    guard() {
      Scanner.checkPageGuard(this.ctx, this, { allowAnyXPage: this.allowAnyXPage });
    }

    wait(ms, { ignoreStop = false } = {}) {
      if (ms <= 0) {
        if (!ignoreStop) this.guard();
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        if (!ignoreStop) {
          try { this.guard(); } catch (e) { reject(e); return; }
        }
        let timer = null;
        const cancel = () => {
          BgTimer.clearTimeout(timer);
          this.activeTimers.delete(cancel);
          if (ignoreStop) resolve();
          else reject(new Error('已暂停，进度已保存'));
        };
        timer = BgTimer.setTimeout(() => {
          this.activeTimers.delete(cancel);
          if (!ignoreStop) {
            try { this.guard(); } catch (e) { reject(e); return; }
          }
          resolve();
        }, ms);
        this.activeTimers.add(cancel);
      });
    }

    async paceCdn(gapMs = CONFIG.CDN_GAP_MS) {
      const waitMs = Math.max(0, this.lastCdnAt + gapMs - Date.now());
      if (waitMs > 0) await this.wait(waitMs);
      this.guard();
      this.lastCdnAt = Date.now();
    }
  }

  // =========================================================================
  // 8. 图像下载、校验、本地落盘与原图替换 (Downloader)
  // =========================================================================
  const Downloader = {
    isJPEG(bytes) {
      const b = new Uint8Array(bytes);
      return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    },

    async ensureJPEG(bytes) {
      const dims = Utils.readImageDimensions(bytes);
      if (Downloader.isJPEG(bytes)) return { bytes, dims };

      const b = new Uint8Array(bytes);
      const isPNG = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
      const isWebP =
        b.length > 12 &&
        String.fromCharCode(b[0], b[1], b[2], b[3]) === 'RIFF' &&
        String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP';
      if (!isPNG && !isWebP) {
        const err = new Error('返回数据非有效图片（非 JPEG/PNG/WebP）');
        err.imageInvalid = true;
        err.httpStatus = 422;
        throw err;
      }
      if (typeof createImageBitmap !== 'function') throw new Error('浏览器不支持本地转码，请升级 Chrome/Edge');

      const bitmap = await createImageBitmap(new Blob([bytes], { type: isPNG ? 'image/png' : 'image/webp' }));
      try {
        if (bitmap.width * bitmap.height > CONFIG.MAX_CONVERT_PIXELS) {
          const err = new Error(`图片尺寸过大 (${bitmap.width}×${bitmap.height})，中止转换`);
          err.imageInvalid = true;
          err.httpStatus = 422;
          throw err;
        }
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('无法创建转换画布');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0);
        const blob = await new Promise((resolve, reject) =>
          canvas.toBlob(v => (v ? resolve(v) : reject(new Error('JPEG 转换失败'))), 'image/jpeg', CONFIG.JPEG_QUALITY)
        );
        const out = await blob.arrayBuffer();
        if (!Downloader.isJPEG(out)) throw new Error('JPEG 转换校验失败');
        return { bytes: out, dims: { width: bitmap.width, height: bitmap.height } };
      } finally {
        bitmap.close();
      }
    },

    fetchBytesOnce(url, ctrl) {
      return new Promise((resolve, reject) => {
        if (ctrl?.stopped) { reject(new Error('已暂停，进度已保存')); return; }
        let settled = false;
        let req = null;

        const finish = (err, data, status) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ctrl && ctrl.activeXhr === req) ctrl.activeXhr = null;
          if (err) {
            const e = new Error(err);
            e.httpStatus = status;
            reject(e);
          } else {
            resolve(data);
          }
        };

        const timer = setTimeout(() => {
          finish('图片请求超时，已暂停', null, 408);
          try { req?.abort?.(); } catch {}
        }, CONFIG.FETCH_TIMEOUT_MS);

        try {
          req = GM_xmlhttpRequest({
            method: 'GET',
            url,
            anonymous: true,
            responseType: 'arraybuffer',
            timeout: CONFIG.FETCH_TIMEOUT_MS,
            onload: r => {
              if (r.status !== 200) {
                const retry = r.responseHeaders?.match(/^retry-after:\s*(.+)$/im)?.[1] || '';
                finish(`HTTP ${r.status}${retry ? ` (Retry-After=${retry})` : ''}`, null, r.status);
                return;
              }
              if (r.finalUrl && !MediaURL.parse(r.finalUrl)) {
                let isTwimgOrX = false;
                try {
                  const host = new URL(r.finalUrl).hostname;
                  isTwimgOrX = /(?:^|\.)(?:twimg\.com|x\.com|twitter\.com)$/i.test(host);
                } catch {}
                if (isTwimgOrX) {
                  finish(`媒体已下架或被替换为占位图 (${r.finalUrl})`, null, 451);
                } else {
                  finish(`图片被重定向至外部域名 (${r.finalUrl})，已暂停`, null, 0);
                }
                return;
              }
              finish(null, r.response, 200);
            },
            onerror: r => finish(`网络或权限错误 (HTTP ${r?.status || 0})，请检查油猴对 pbs.twimg.com 授权`, null, r?.status || 0),
            ontimeout: () => finish('图片请求超时', null, 408),
            onabort: () => finish(ctrl?.stopped ? '已暂停，进度已保存' : '图片请求已中止', null, -1),
          });
          if (ctrl) ctrl.activeXhr = req;
        } catch (e) {
          finish('请求启动失败：' + e.message, null, 0);
        }
      }).then(Downloader.ensureJPEG);
    },

    async fetchBytes(url, ctrl) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await Downloader.fetchBytesOnce(url, ctrl);
        } catch (e) {
          const transient = [500, 502, 503, 504, 408].includes(e.httpStatus);
          if (ctrl?.stopped || !transient || attempt >= CONFIG.TRANSIENT_RETRY_DELAYS.length) throw e;
          await ctrl.wait(CONFIG.TRANSIENT_RETRY_DELAYS[attempt]);
        }
      }
    },

    async fetchBest(img, manualInput, ctrl, { onFallback, cdnGapMs = CONFIG.CDN_GAP_MS } = {}) {
      img.attempts = [];
      const urls = MediaURL.candidates(img, manualInput);
      for (const url of urls) {
        await ctrl.paceCdn(cdnGapMs);
        try {
          const { bytes, dims } = await Downloader.fetchBytes(url, ctrl);
          img.downloadedURL = url;
          if (dims) { img.width = dims.width; img.height = dims.height; }
          img.bytes = bytes.byteLength;
          img.origVerified = MediaURL.isOrigURL(url);
          img.localExisting = false;
          img.attempts.push({ url, status: 200 });
          return { bytes, dims, url };
        } catch (e) {
          img.attempts.push({ url, status: e.httpStatus || 0, error: e.message });
          if ([403, 451, 400, 415, 422].includes(e.httpStatus) || e.imageInvalid) {
            const code = e.httpStatus || 422;
            const err = new Error(`${img.file} 不可用 (HTTP ${code})`);
            err.imageMissing = true;
            err.httpStatus = code;
            throw err;
          }
          if (![404, 410].includes(e.httpStatus)) throw e;
          onFallback?.(img, url);
        }
      }
      const err = new Error(`${img.file} 所有分辨率均 404/410`);
      err.imageMissing = true;
      err.httpStatus = 404;
      throw err;
    },

    probeStatus(url, ctrl) {
      return new Promise((resolve, reject) => {
        if (ctrl?.stopped) { reject(new Error('已暂停，进度已保存')); return; }
        let settled = false;
        let req = null;
        const finish = (err, status) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ctrl && ctrl.activeXhr === req) ctrl.activeXhr = null;
          err ? reject(err) : resolve(status);
        };
        const timer = setTimeout(() => {
          try { req?.abort?.(); } catch {}
          finish(null, 408);
        }, 15000);
        try {
          req = GM_xmlhttpRequest({
            method: 'HEAD',
            url,
            anonymous: true,
            timeout: 15000,
            onload: r => {
              if (r.status === 200 && r.finalUrl && !MediaURL.parse(r.finalUrl)) {
                finish(null, 451);
                return;
              }
              finish(null, r.status);
            },
            onerror: () => finish(null, 0),
            ontimeout: () => finish(null, 408),
            onabort: () => finish(new Error(ctrl?.stopped ? '已暂停，进度已保存' : '探测已中止')),
          });
          if (ctrl) ctrl.activeXhr = req;
        } catch {
          finish(null, 0);
        }
      });
    },

    browserDownload(img) {
      const targetUrl = MediaURL.originalJPEG(img.url);
      if (!targetUrl) return Promise.reject(new Error('无法构造原图地址'));
      img.downloadedURL = targetUrl;
      img.origVerified = false;
      return new Promise((resolve, reject) => {
        let settled = false;
        const end = (ok, err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ok ? resolve({ url: targetUrl }) : reject(new Error(err));
        };
        const timer = setTimeout(() => end(false, '浏览器下载超时'), CONFIG.FETCH_TIMEOUT_MS);
        try {
          GM_download({
            url: targetUrl,
            name: img.file,
            saveAs: false,
            onload: () => end(true),
            onerror: e => end(false, `浏览器下载失败 [${e?.error || 'unknown'}]`),
            ontimeout: () => end(false, '浏览器下载超时'),
          });
        } catch (e) {
          end(false, e.message);
        }
      });
    },

    async readLocalFileInfo(directory, name) {
      try {
        const handle = await directory.getFileHandle(name);
        const file = await handle.getFile();
        const head = await file.slice(0, 65536).arrayBuffer();
        const validJpeg = Downloader.isJPEG(head);
        let dims = Utils.readImageDimensions(head);
        if (validJpeg && !dims && file.size > 65536 && file.size <= 40 * 1024 * 1024) {
          dims = Utils.readImageDimensions(await file.arrayBuffer());
        }
        return { exists: true, handle, size: file.size, validJpeg, dims };
      } catch (e) {
        if (e.name === 'NotFoundError') return { exists: false };
        throw e;
      }
    },

    async writeFileAtomic(directory, name, bytes) {
      let writable;
      try {
        const handle = await directory.getFileHandle(name, { create: true });
        writable = await handle.createWritable();
        await writable.write(bytes);
        await writable.close();
        writable = null;
        const saved = await handle.getFile();
        if (saved.size !== bytes.byteLength || !Downloader.isJPEG(await saved.slice(0, 4).arrayBuffer())) {
          throw new Error('落盘校验失败');
        }
        return saved.size;
      } catch (e) {
        await writable?.abort?.().catch(() => {});
        throw new Error(`写入 ${name} 失败：${e.message}`);
      }
    },

    async saveImage(img, { directory, browserMode, manualInput, ctrl, onFallback }) {
      img.file = MediaURL.fileName(img.url);
      if (browserMode) {
        await ctrl.paceCdn();
        await Downloader.browserDownload(img);
        return { skippedExisting: false };
      }
      if (!directory) throw new Error('未选保存文件夹，请先点「选择目录」');

      const existed = await Downloader.readLocalFileInfo(directory, img.file);
      if (existed.exists) {
        if (!existed.validJpeg) {
          throw new Error(`目录已有损坏或非 JPG 同名文件 ${img.file}，已暂停避免覆盖`);
        }
        img.localExisting = true;
        img.origVerified = false;
        if (existed.dims) { img.width = existed.dims.width; img.height = existed.dims.height; }
        img.bytes = existed.size;
        return { skippedExisting: true, dims: existed.dims, size: existed.size };
      }

      const { bytes, dims, url } = await Downloader.fetchBest(img, manualInput, ctrl, { onFallback });
      ctrl.guard();

      const recheck = await Downloader.readLocalFileInfo(directory, img.file);
      if (recheck.exists) return { skippedExisting: true, dims: recheck.dims, size: recheck.size };

      const size = await Downloader.writeFileAtomic(directory, img.file, bytes);
      return { skippedExisting: false, dims, size, url };
    },
  };

  // =========================================================================
  // 9. 页面交互：敏感图展开、关注检查、安全取消点赞 (PageActions)
  // =========================================================================
  const PageActions = {
    _scriptClickingUnlike: false,

    async revealSensitiveMedia(article, includeQuoted, ctrl) {
      const quoteContainers = Scanner.findQuoteContainers(article, Scanner.tweetIdOf(article) || '');
      const btns = Scanner.findSensitiveRevealButtons(article, quoteContainers, includeQuoted ? 'all' : 'own');
      if (!btns.length) return false;
      for (const btn of btns) {
        ctrl.guard();
        btn.click();
      }
      const deadline = Date.now() + CONFIG.MEDIA_READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await ctrl.wait(200);
        const extracted = Scanner.extractTweet(article);
        const stillMasked = extracted && (extracted.hasOwnSensitiveOverlay || (includeQuoted && extracted.hasQuotedSensitiveOverlay));
        if (extracted && !stillMasked && !extracted.incomplete) return true;
      }
      return true;
    },

    async waitForCompleteMedia(id, includeQuoted, ctrl) {
      let article = Scanner.findArticle(id);
      if (!article) return null;
      article.scrollIntoView({ block: 'center', behavior: 'instant' });
      await ctrl.wait(250);

      article = Scanner.findArticle(id);
      if (!article) return null;
      let post = Scanner.extractTweet(article);
      const needsReveal = post && (post.hasOwnSensitiveOverlay || (includeQuoted && post.hasQuotedSensitiveOverlay));
      if (needsReveal) {
        await PageActions.revealSensitiveMedia(article, includeQuoted, ctrl);
        article = Scanner.findArticle(id);
        post = article ? Scanner.extractTweet(article) : null;
      }

      const deadline = Date.now() + CONFIG.MEDIA_READY_TIMEOUT_MS;
      while (post && post.incomplete && Date.now() < deadline) {
        await ctrl.wait(250);
        article = Scanner.findArticle(id);
        if (!article) return null;
        post = Scanner.extractTweet(article);
      }
      return post;
    },

    followFromMenu(menu, author) {
      const esc = Utils.escapeRegExp(author);
      const named = new RegExp(`@${esc}(?![a-z0-9_])`, 'i');
      const unfollowRe = new RegExp(`^(?:(?:取消关注|取消關注|unfollow)\\s*@${esc}|@${esc}\\s*(?:さんのフォローを解除|님을\\s*언팔로우))$`, 'i');
      const followRe = new RegExp(`^(?:(?:关注|關注|follow)\\s*@${esc}|@${esc}\\s*(?:さんをフォロー|님을\\s*팔로우))$`, 'i');
      for (const el of menu.querySelectorAll('[role="menuitem"]')) {
        const text = el.textContent.trim();
        if (!named.test(text)) continue;
        if (unfollowRe.test(text)) return 'following';
        if (followRe.test(text)) return 'not-following';
      }
      return 'unknown';
    },

    findOpenMenu() {
      return document.querySelector('[role="menu"]:not([data-closed]):not([data-ending-style])');
    },

    async closeMenu(caret, ctrl) {
      const anyMenu = () => document.querySelector('[role="menu"]');
      if (!anyMenu()) return;

      // 1) 新版 X (Base UI) 在 Escape 后会进入 data-closed/data-ending-style 渐隐卸载阶段（约 150-400ms，后台标签更久）
      //    因此若已在关闭动画中，绝不再次点击 caret（否则会重新打开菜单）。
      const open = PageActions.findOpenMenu();
      if (open) {
        const evOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
        (document.activeElement || open).dispatchEvent(new KeyboardEvent('keydown', evOpts));
        document.dispatchEvent(new KeyboardEvent('keydown', evOpts));
      }
      for (let i = 0; i < 30 && anyMenu(); i++) {
        await ctrl.wait(40, { ignoreStop: true });
      }

      // 2) 若仍处于打开状态（非 data-closed），再尝试点击 caret 或外部区域关闭
      if (PageActions.findOpenMenu() && caret && caret.getAttribute('aria-expanded') === 'true') {
        caret.click();
        for (let i = 0; i < 20 && anyMenu(); i++) {
          await ctrl.wait(40, { ignoreStop: true });
        }
      }
      if (PageActions.findOpenMenu()) {
        const layer = document.querySelector('#layers [data-testid="mask"], #layers > div > div > div');
        if (layer && !layer.querySelector('[role="menu"]')) {
          layer.click();
        } else {
          document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerType: 'mouse' }));
          document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
        for (let i = 0; i < 15 && anyMenu(); i++) {
          await ctrl.wait(40, { ignoreStop: true });
        }
      }
      if (PageActions.findOpenMenu()) {
        throw new Error('页面菜单未能自动关闭，请手动关闭后继续');
      }
    },

    async checkFollowStatus(id, author, ctrl) {
      // 优先直接读取 X 内存中的 relationship_perspectives.following（零菜单闪烁、大幅降 CPU）
      const fromStore = XStore.readFollowStatus(id, author);
      if (fromStore === 'following' || fromStore === 'not-following') {
        return fromStore;
      }

      const article = Scanner.findArticle(id);
      const moreBtn = article ? Scanner.findMoreButton(article) : null;
      if (!moreBtn) return 'unknown';
      // 若前一个菜单仍在 Base UI 渐隐动画中，短暂等待其卸载完毕
      for (let i = 0; i < 15 && document.querySelector('[role="menu"][data-closed], [role="menu"][data-ending-style]'); i++) {
        await ctrl.wait(40, { ignoreStop: true });
      }
      if (PageActions.findOpenMenu()) throw new Error('请先关闭页面已打开的菜单');

      ctrl.guard();
      moreBtn.click();
      let menu = null;
      try {
        const deadline = Date.now() + CONFIG.MENU_TIMEOUT_MS;
        while (Date.now() < deadline) {
          menu = PageActions.findOpenMenu();
          if (menu && menu.querySelector('[role="menuitem"]')) break;
          await ctrl.wait(40);
        }
        return menu ? PageActions.followFromMenu(menu, author) : 'unknown';
      } finally {
        await PageActions.closeMenu(moreBtn, ctrl);
      }
    },

    async unlikePost(post, record, state, scope, ctrl, onStatus, successLabel = '已取消点赞') {
      const prune = () => {
        state.unlikeTimes = state.unlikeTimes.filter(t => Date.now() - t < CONFIG.UNLIKE_WINDOW_MS);
        return state.unlikeTimes;
      };

      let times = prune();
      if (times.length >= CONFIG.UNLIKE_WINDOW_LIMIT) {
        // 仅进入冷却前刷盘一次，禁止在每秒循环内重复写盘造成 CPU 暴涨
        Store.commit(scope, state, { syncBackup: false });
        while (times.length >= CONFIG.UNLIKE_WINDOW_LIMIT) {
          const remaining = Math.max(1000, Math.min(...times) + CONFIG.UNLIKE_WINDOW_MS - Date.now() + 500);
          onStatus(`取消点赞冷却中 (${Math.ceil(remaining / 1000)}s)`);
          await ctrl.wait(Math.min(remaining, 1000));
          times = prune();
        }
      }

      const nextGap = Math.max(0, (times.at(-1) || 0) + CONFIG.UNLIKE_GAP_MS - Date.now());
      if (nextGap > 0) await ctrl.wait(nextGap);
      ctrl.guard();

      let article = Scanner.findArticle(post.id);
      if (!article) {
        // 原帖在等待间隔期间被虚拟列表回收：图片已存盘，不再抛错卡死重试
        return { status: 'offscreen' };
      }
      const rect = article.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight) {
        article.scrollIntoView({ block: 'center', behavior: 'instant' });
        await ctrl.wait(120);
        article = Scanner.findArticle(post.id);
        if (!article) return { status: 'offscreen' };
      }

      const { button, liked } = Scanner.findLikeButton(article);
      if (!button) return { status: 'offscreen' };
      if (!liked) {
        // 原帖已处于未点赞状态（例如手动取消过或前一次已生效）：直接收尾，绝不报错重试
        return { status: 'already-unliked' };
      }

      record.outcome = '取消点赞待核实';
      Store.touchRecord(record);
      state.unlikeTimes.push(Date.now());
      Store.commit(scope, state, { clearPreImport: true, syncBackup: true });

      PageActions._scriptClickingUnlike = true;
      try {
        button.click();
      } finally {
        PageActions._scriptClickingUnlike = false;
      }

      const deadline = Date.now() + CONFIG.UNLIKE_CONFIRM_TIMEOUT_MS;
      let confirmed = false;
      let vanished = false;
      let vanishedSince = 0;
      while (Date.now() < deadline) {
        await ctrl.wait(120, { ignoreStop: true });
        const cur = Scanner.findArticle(post.id);
        if (!cur) {
          // X 取消点赞后可能直接把该帖从喜欢列表瞬间移除；仍停留在同页且持续消失 >=450ms 即确认已取消
          const nowCtx = PageContext.detect();
          if (!nowCtx || nowCtx.routeKey !== ctrl.ctx?.routeKey) break;
          if (!vanishedSince) vanishedSince = Date.now();
          else if (Date.now() - vanishedSince >= CONFIG.UNLIKE_VANISH_CONFIRM_MS) {
            confirmed = true;
            vanished = true;
            break;
          }
          continue;
        }
        vanishedSince = 0;
        const after = Scanner.findLikeButton(cur);
        if (after.button && !after.liked) {
          confirmed = true;
          break;
        }
      }
      if (!confirmed) {
        throw new Error(`取消点赞未在界面确认 (@${post.author})，可在视图切到「待核实」手动确认`);
      }
      record.outcome = successLabel;
      record.unlikedAt = new Date().toISOString();
      Store.recordUnliked(state, {
        id: record.id,
        author: record.author,
        authorName: record.authorName,
        url: record.url,
        imageLink: record.imageLink || record.files?.[0]?.downloadedURL || record.files?.[0]?.url || '',
        at: record.unlikedAt,
        source: 'auto',
      });
      Store.touchRecord(record);
      return { status: 'unliked', vanished };
    },
  };

  // =========================================================================
  // 10. 自动滚动追踪器 (ScrollTracker)
  // =========================================================================
  class ScrollTracker {
    constructor(settleMs = CONFIG.SCROLL_SETTLE_MS) {
      this.settleMs = settleMs;
      this.seenIds = new Set();
      this.maxScrollTop = 0;
      this.maxScrollHeight = 0;
      this.stallRounds = 0;
      this.lockedRounds = 0;
    }

    reset() {
      this.maxScrollTop = 0;
      this.maxScrollHeight = 0;
      this.stallRounds = 0;
      this.lockedRounds = 0;
    }

    onItemRemoved() {
      // 当取消点赞导致帖子从喜欢列表瞬间消失、页面高度骤减时，动态回落水位，避免后续误判“卡住/到底”
      const se = document.scrollingElement || document.documentElement;
      const top = Math.round(se.scrollTop || window.scrollY || 0);
      const height = Math.round(se.scrollHeight || 0);
      this.maxScrollTop = Math.min(this.maxScrollTop, top);
      this.maxScrollHeight = Math.min(this.maxScrollHeight, height);
      this.stallRounds = 0;
      this.lockedRounds = 0;
    }

    observe(entries) {
      const se = document.scrollingElement || document.documentElement;
      const top = Math.round(se.scrollTop || window.scrollY || 0);
      const height = Math.round(se.scrollHeight || 0);
      let newTweets = 0;
      for (const { post } of entries) {
        if (!this.seenIds.has(post.id)) {
          this.seenIds.add(post.id);
          newTweets++;
        }
      }

      const movedDown = top > this.maxScrollTop + 30;
      const grewHeight = height > this.maxScrollHeight + 80;
      if (top > this.maxScrollTop) this.maxScrollTop = top;
      if (height > this.maxScrollHeight) this.maxScrollHeight = height;

      if (newTweets > 0 || movedDown || grewHeight) {
        this.stallRounds = 0;
        this.lockedRounds = 0;
        return true;
      }
      return false;
    }

    async advance(ctrl, onStatus) {
      const se = document.scrollingElement || document.documentElement;
      const beforeTop = Math.round(se.scrollTop || window.scrollY || 0);
      const beforeHeight = Math.round(se.scrollHeight || 0);
      const clientH = Math.round(se.clientHeight || window.innerHeight || 800);
      const atBottom = beforeTop + clientH >= beforeHeight - 24;

      if (Scanner.hasRetryPrompt()) {
        return { stopReason: '页面出现“重试”加载失败提示，已停止滚动' };
      }

      const step = Math.max(CONFIG.SCROLL_MIN_STEP_PX, Math.round(window.innerHeight * CONFIG.SCROLL_STEP_RATIO));
      if (atBottom) {
        window.scrollTo({ top: se.scrollHeight, behavior: 'instant' });
      } else {
        window.scrollBy({ top: step, behavior: 'instant' });
      }

      const baseWait = atBottom ? CONFIG.SCROLL_BOTTOM_WAIT_MS : this.settleMs;
      const waitMs = document.hidden ? baseWait + CONFIG.BG_SCROLL_EXTRA_WAIT_MS : baseWait;
      await ctrl.wait(waitMs);

      const afterTop = Math.round(se.scrollTop || window.scrollY || 0);
      const afterHeight = Math.round(se.scrollHeight || 0);
      const nowAtBottom = afterTop + clientH >= afterHeight - 24;
      const entries = App.scanVisible();
      const progressed = this.observe(entries);
      const movedThisStep = afterTop - beforeTop > 20;

      if (progressed || movedThisStep) {
        this.stallRounds = 0;
        this.lockedRounds = 0;
        return { stopReason: null, entries };
      }

      if (Scanner.hasRetryPrompt()) {
        return { stopReason: '页面出现“重试”加载失败提示，已停止滚动' };
      }

      const spinning = Scanner.hasLoadingSpinner();
      this.stallRounds++;

      if (!nowAtBottom && Math.abs(afterTop - beforeTop) < 10) {
        this.lockedRounds++;
        if (this.lockedRounds >= CONFIG.STALL_ROUNDS_LOCKED) {
          return { stopReason: '页面无法继续向下滚动，已自动停止' };
        }
      } else {
        this.lockedRounds = 0;
      }

      const limit = spinning ? CONFIG.STALL_ROUNDS_SPINNER : CONFIG.STALL_ROUNDS_IDLE;
      onStatus(
        nowAtBottom
          ? `${spinning ? '等待底部加载' : '检测列表底部'} (${this.stallRounds}/${limit})`
          : `滚动查找中 (${this.stallRounds}/${limit})`
      );

      if (this.stallRounds >= limit) {
        return {
          stopReason: nowAtBottom
            ? (spinning ? '底部加载超时，已停止' : '已到达列表底部，暂无更多贴文')
            : '页面长时间无新贴文，已停止',
        };
      }
      return { stopReason: null, entries };
    }
  }

  // =========================================================================
  // 11. 应用核心引擎与精简面板 UI (App)
  // =========================================================================
  const App = {
    ctx: null,
    state: null,
    origCache: null,
    layoutPrefs: null,
    directory: null,
    savedDirHandle: null,
    running: false,
    ctrl: null,
    batch: [],
    message: '就绪',
    historyView: 'history',
    historySearch: '',
    historyPage: 0,
    host: null,
    root: null,
    _renderRaf: 0,
    _lastFullRenderAt: 0,
    _renderTimer: null,
    _searchTimer: null,
    _origTitle: '',
    _tabTitlePrefix: '',
    _unlikeBarDismissed: false,
    _unlikeClickHandler: null,

    autoUnlike() {
      const cb = App.root?.querySelector('#autoUnlike');
      return cb ? cb.checked : (App.state?.prefs?.autoUnlike ?? true);
    },

    confirmManualUnlike() {
      const cb = App.root?.querySelector('#confirmManualUnlike');
      return cb ? cb.checked : Boolean(App.state?.prefs?.confirmManualUnlike);
    },

    includeQuoted() {
      const cb = App.root?.querySelector('#includeQuoted');
      return cb ? cb.checked : (App.state?.prefs?.includeQuoted ?? true);
    },

    includeReposts() {
      const cb = App.root?.querySelector('#includeReposts');
      return cb ? cb.checked : Boolean(App.state?.prefs?.includeReposts);
    },

    includeMissingUpgrade() {
      const cb = App.root?.querySelector('#includeMissingUpgrade');
      return cb ? cb.checked : Boolean(App.state?.prefs?.includeMissingUpgrade);
    },

    batchLimit() {
      const el = App.root?.querySelector('#batchLimit');
      const v = el ? Number(el.value) : Number(App.state?.prefs?.batchLimit);
      return Number.isFinite(v)
        ? Math.max(CONFIG.BATCH_LIMIT_MIN, Math.min(CONFIG.BATCH_LIMIT_MAX, Math.round(v)))
        : CONFIG.BATCH_LIMIT;
    },

    browserMode() {
      return Boolean(App.root?.querySelector('#browserMode')?.checked);
    },

    manualLink() {
      return App.root?.querySelector('#imageLink')?.value.trim() || '';
    },

    postGapMs() {
      const sec = Number(App.root?.querySelector('#gap')?.value);
      return Math.max(CONFIG.GAP_MIN_MS, (Number.isFinite(sec) && sec > 0 ? sec : CONFIG.GAP_DEFAULT_SEC) * 1000);
    },

    setTabTitle(tag) {
      if (!tag) {
        App.restoreTabTitle();
        return;
      }
      if (!App._tabTitlePrefix) {
        App._origTitle = document.title;
      }
      const nextPrefix = `[${tag}] `;
      if (App._tabTitlePrefix === nextPrefix) return;
      App._tabTitlePrefix = nextPrefix;
      const base = App._origTitle || document.title.replace(/^\[[^\]]+\]\s*/, '');
      document.title = `${nextPrefix}${base}`;
    },

    restoreTabTitle() {
      if (!App._tabTitlePrefix) return;
      const clean = App._origTitle || document.title.replace(/^\[[^\]]+\]\s*/, '');
      App._tabTitlePrefix = '';
      App._origTitle = '';
      if (document.title !== clean) document.title = clean;
    },

    renderStatus() {
      if (!App.root) return;
      const statusEl = App.root.querySelector('#status');
      if (statusEl && statusEl.textContent !== App.message) statusEl.textContent = App.message;
      const badge = App.root.querySelector('#badge');
      if (badge) {
        const nextText = App.running
          ? (document.hidden ? (BgTimer.isWorkerActive() ? '后台运行·保活' : '后台运行') : '运行中')
          : '就绪';
        const nextState = App.running ? 'run' : 'idle';
        if (badge.textContent !== nextText) badge.textContent = nextText;
        if (badge.dataset.state !== nextState) badge.dataset.state = nextState;
      }
    },

    setStatus(text, titleTag = '') {
      App.message = text;
      App.renderStatus();
      if (App.running && titleTag) App.setTabTitle(titleTag);
    },

    scheduleRender() {
      if (!App.root) return;
      App.renderStatus();
      // 后台标签页跳过 rAF 与 50 行表格 DOM 重绘，切回前台由 visibilitychange 立刻同步
      if (document.hidden) return;
      if (App._renderRaf || App._renderTimer) return;
      const elapsed = Date.now() - App._lastFullRenderAt;
      if (App.running && elapsed < CONFIG.RENDER_MIN_INTERVAL_MS) {
        App._renderTimer = setTimeout(() => {
          App._renderTimer = null;
          App._renderRaf = requestAnimationFrame(() => {
            App._renderRaf = 0;
            App.render();
          });
        }, CONFIG.RENDER_MIN_INTERVAL_MS - elapsed);
        return;
      }
      App._renderRaf = requestAnimationFrame(() => {
        App._renderRaf = 0;
        App.render();
      });
    },

    commitState(opts = {}) {
      if (!App.ctx || !App.state) return;
      if (opts.immediate) {
        Store.commit(App.ctx.storageScope, App.state, { ...opts, syncBackup: opts.syncBackup !== false });
      } else {
        Store.scheduleCommit(App.ctx.storageScope, App.state, opts);
      }
    },

    updateRunProgress(status) {
      if (!App.state?.lastRun) return;
      App.state.lastRun.ids = [...App.batch];
      App.state.lastRun.status = status;
      App.state.lastRun.message = App.message;
      if (status !== 'running') App.state.lastRun.endedAt = new Date().toISOString();
    },

    isUsingPhotoGrid() {
      if (!App.ctx || App.ctx.kind !== 'profile') return false;
      if (App.ctx.subMode === 'photo-grid') return true;
      if (App.ctx.subMode === 'media-auto') return Scanner.scopedMediaTiles().length > 0;
      return false;
    },

    scanVisible() {
      const entries = [];
      let dirty = false;

      if (App.isUsingPhotoGrid()) {
        for (const tile of Scanner.scopedMediaTiles()) {
          const post = Scanner.extractMediaTile(tile, App.ctx.target);
          if (!post) continue;
          entries.push({ node: tile, post });
          if (!App.state.records[post.id]) {
            App.state.records[post.id] = {
              id: post.id,
              author: post.author,
              authorName: post.authorName || post.author,
              url: post.url,
              firstSeen: new Date().toISOString(),
              files: [],
              done: false,
              counted: false,
              outcome: '待处理',
            };
            dirty = true;
          }
          const rec = App.state.records[post.id];
          if (!rec.done && Store.rememberPost(rec, post)) dirty = true;
        }
      } else {
        const filterOwnOnly = App.ctx?.kind === 'profile' && !App.includeReposts();
        for (const article of Scanner.scopedArticles()) {
          const post = Scanner.extractTweet(article);
          if (!post) continue;
          if (filterOwnOnly && post.author.toLowerCase() !== App.ctx.target.toLowerCase()) continue;
          entries.push({ node: article, post });
          if (!App.state.records[post.id]) {
            App.state.records[post.id] = {
              id: post.id,
              author: post.author,
              authorName: post.authorName || '',
              url: post.url,
              firstSeen: new Date().toISOString(),
              files: [],
              done: false,
              counted: false,
              outcome: '待处理',
            };
            dirty = true;
          }
          const rec = App.state.records[post.id];
          if (post.authorName && rec.authorName !== post.authorName) {
            rec.authorName = post.authorName;
            dirty = true;
          }
          if (!rec.done && Store.rememberPost(rec, post)) dirty = true;
        }
      }

      if (dirty) App.commitState();
      return entries;
    },

    nextQueued(entries, { allowHistoricalSnapshots = false } = {}) {
      const sortedEntries = [...entries].sort(
        (a, b) => a.node.getBoundingClientRect().top - b.node.getBoundingClientRect().top
      );
      const needs = r => !r.done && !Store.pendingCheck(r);
      const limit = App.batchLimit();
      const inBatchSet = new Set(App.batch);

      for (const e of sortedEntries) {
        const r = App.state.records[e.post.id];
        if (r && inBatchSet.has(r.id) && needs(r)) return { record: r, entry: e, visible: true };
      }
      if (App.batch.length < limit) {
        for (const e of sortedEntries) {
          const r = App.state.records[e.post.id];
          if (r && !inBatchSet.has(r.id) && needs(r)) return { record: r, entry: e, visible: true };
        }
      }
      for (const id of App.batch) {
        const r = App.state.records[id];
        if (r && needs(r) && Store.snapshotReady(r)) return { record: r, entry: null, visible: false };
      }
      if (allowHistoricalSnapshots && App.batch.length < limit) {
        // 自动消化历史积压的「待处理」就绪快照（上次满额/中断留下的）
        const historical = Object.values(App.state.records)
          .filter(r => r && !inBatchSet.has(r.id) && needs(r) && Store.snapshotReady(r))
          .sort((a, b) => Store.activityTime(b) - Store.activityTime(a));
        if (historical.length) {
          return { record: historical[0], entry: null, visible: false, fromHistory: true };
        }
      }
      return null;
    },

    priorPostFailure(record) {
      return (
        record.postFailure === true ||
        /组图未|虚拟列表回收|节点|离开视区|敏感内容/.test(record.lastError || '')
      );
    },

    recordFailure(record, error, resuming) {
      record.lastError = error.message;
      record.lastErrorAt = new Date().toISOString();
      Store.touchRecord(record);
      if (Store.pendingCheck(record)) return false;
      record.postFailure = Boolean(error.postLocal);
      if (error.postLocal && resuming) record.resumeFailures = (record.resumeFailures || 0) + 1;
      if (error.postLocal && record.resumeFailures >= 3) {
        record.skippedMedia = 'repeated-failure';
        record.done = true;
        record.counted = true;
        record.lastVisit = new Date().toISOString();
        record.outcome = '跳过：重试3次失败';
        return true;
      }
      if (!record.done) {
        record.outcome = `暂停：${error.message}${error.postLocal ? ` (${record.resumeFailures || 0}/3)` : ''}`;
      }
      return false;
    },

    async processPost(post, record, ctrl) {
      if (Store.pendingCheck(record)) {
        throw new Error('此贴取消点赞待核实，请在下方视图切到「待核实」手动确认');
      }

      const isLikesMode = App.ctx.kind === 'likes';
      const incQuoted = App.includeQuoted();
      const targetImages = incQuoted ? [...post.images, ...(post.quotedImages || [])] : [...post.images];

      if (post.hasOwnSensitiveOverlay || (incQuoted && post.hasQuotedSensitiveOverlay)) {
        throw Utils.postError('敏感内容遮罩未能自动展开，请手动点开“显示”后继续');
      }
      if (post.unavailableMedia && !targetImages.length) {
        record.skippedMedia = 'unavailable';
        record.outcome = '跳过：媒体已失效';
        record.done = true;
        Store.touchRecord(record);
        return;
      }
      if (post.hasVideo && !targetImages.length) {
        record.skippedMedia = 'video';
        record.mediaEvidence = post.videoEvidence || [];
        record.outcome = post.gridFallback ? '网格跳过(可能为混合贴)' : '跳过：纯视频/动图';
        record.done = true;
        Store.touchRecord(record);
        return;
      }
      if (post.incomplete && !post.hasVideo) {
        const where = Scanner.findArticle(post.id) ? '' : ' [离屏历史快照]';
        throw Utils.postError(`组图未完整加载 (@${post.author})${where}，请展开后继续`);
      }
      if (!targetImages.length) {
        if (incQuoted && post.hasQuotedVideo) {
          record.skippedMedia = 'quoted-video';
          record.outcome = '跳过：引用视频/动图';
        } else {
          record.outcome = '跳过：无静态图';
        }
        record.done = true;
        Store.touchRecord(record);
        return;
      }

      const isMixedWithVideo = Boolean(post.hasVideo || (incQuoted && post.hasQuotedVideo));
      const isOwnPost = post.author.toLowerCase() === App.ctx.owner.toLowerCase();
      const wantUnlike = isLikesMode && App.autoUnlike() && !isMixedWithVideo && !isOwnPost;
      const articleNow = Scanner.findArticle(post.id);
      const onPage = Boolean(articleNow);

      record.offPageDownload = !onPage && !post.fromGrid;
      record.hasVideo = Boolean(post.hasVideo);
      record.hasQuotedVideo = Boolean(post.hasQuotedVideo);

      // 若原帖在视区且已经处于未点赞状态，提前跳过查关注与取赞流程，避免多余菜单操作
      const preLike = articleNow ? Scanner.findLikeButton(articleNow) : { button: null, liked: false };
      const alreadyUnlikedOnPage = Boolean(onPage && preLike.button && !preLike.liked);

      if (wantUnlike) {
        if (alreadyUnlikedOnPage) {
          const storeFollow = XStore.readFollowStatus(post.id, post.author);
          record.follow = storeFollow !== 'unknown' ? storeFollow : (record.follow || 'unknown');
        } else {
          record.follow = onPage ? await PageActions.checkFollowStatus(post.id, post.author, ctrl) : 'unknown';
          Store.touchRecord(record);
        }
      } else if (!isLikesMode) {
        record.follow = 'profile';
      } else if (isOwnPost) {
        record.follow = 'self';
      }

      const startedDlAt = Date.now();
      let missing = 0;
      let origCacheDirty = false;
      for (let i = 0; i < targetImages.length; i++) {
        const img = targetImages[i];
        if (Store.completedImage(record, img)) continue;
        App.setStatus(`下载 ${post.id} (${i + 1}/${targetImages.length})${img.quoted ? ' [引用]' : ''}${post.hasVideo ? ' [混合图]' : ''}`);
        record.imageLink = img.url;
        let saveRes;
        try {
          saveRes = await Downloader.saveImage(img, {
            directory: App.directory,
            browserMode: App.browserMode(),
            manualInput: App.manualLink(),
            ctrl,
            onFallback: fImg => App.setStatus(`${fImg.file} 原图不可用，尝试次级尺寸`),
          });
        } catch (e) {
          if (!e.imageMissing) throw e;
          missing++;
          record.missing = true;
          record.unavailableImages = record.unavailableImages || [];
          record.unavailableImages.push({ file: img.file, status: e.httpStatus || 0, attempts: img.attempts });
          Store.touchRecord(record);
          App.commitState({ clearPreImport: true });
          continue;
        }

        const mid = MediaURL.mediaId(img.url);
        if (!saveRes.skippedExisting && img.origVerified && img.bytes) {
          App.origCache[mid] = { status: 'orig', w: img.width || 0, h: img.height || 0, size: img.bytes, checkedAt: Date.now() };
          record.imageLink = img.downloadedURL || img.url;
          origCacheDirty = true;
        }
        record.files.push({
          index: img.index,
          url: img.url,
          downloadedURL: saveRes.skippedExisting ? '' : (img.downloadedURL || img.url),
          file: img.file,
          width: img.width,
          height: img.height,
          bytes: img.bytes,
          quoted: Boolean(img.quoted),
          localExisting: Boolean(saveRes.skippedExisting),
          origVerified: Boolean(!saveRes.skippedExisting && img.origVerified),
          completedAt: new Date().toISOString(),
        });
        Store.touchRecord(record);
        if (i === targetImages.length - 1) App.commitState({ clearPreImport: true });
      }
      if (origCacheDirty) Store.saveOrigCache(App.ctx.owner, App.origCache);

      if (missing) {
        record.outcome = record.files.length > 0
          ? `已存部分图，${missing}张缺图`
          : `缺图：${missing}张不可用`;
        record.done = true;
        Store.touchRecord(record);
        return;
      }

      ctrl.guard();

      if (!isLikesMode) {
        record.outcome = post.gridFallback
          ? '网格单图(未取多图)'
          : (post.hasVideo ? '混合贴已存图' : '已保存原图');
        record.done = true;
        Store.touchRecord(record);
        return;
      }

      if (isMixedWithVideo) {
        record.skippedMedia = 'mixed-saved';
        record.outcome = '混合贴：已存图（保留点赞）';
        record.done = true;
        Store.touchRecord(record);
        return;
      }

      if (alreadyUnlikedOnPage) {
        record.outcome = '已保存（原帖已未点赞）';
        record.done = true;
        Store.touchRecord(record);
        return;
      }

      record.outcome = App.autoUnlike() ? '已保存（保留点赞）' : '已保存（未开自动取赞）';
      Store.touchRecord(record);

      let vanishedOnUnlike = false;
      if (wantUnlike && record.follow === 'following') {
        if (Date.now() - startedDlAt > 15000 && Scanner.findArticle(post.id)) {
          record.follow = await PageActions.checkFollowStatus(post.id, post.author, ctrl);
        }
        if (record.follow === 'following') {
          const unlikeRes = await PageActions.unlikePost(post, record, App.state, App.ctx.storageScope, ctrl, App.setStatus);
          if (unlikeRes?.status === 'already-unliked') {
            record.outcome = '已保存（原帖已未点赞）';
          } else if (unlikeRes?.status === 'offscreen') {
            record.outcome = '已保存（离屏未取赞）';
          } else if (unlikeRes?.vanished) {
            vanishedOnUnlike = true;
          }
          if (unlikeRes?.status === 'unliked') App._unlikeBarDismissed = false;
        } else {
          record.outcome = '已保存（关注状态变化，保留点赞）';
        }
      } else if (wantUnlike && record.follow === 'unknown') {
        record.outcome = record.offPageDownload ? '已保存（离屏保留点赞）' : '已保存（关注未知）';
      }
      record.done = true;
      Store.touchRecord(record);
      return { vanishedOnUnlike };
    },

    async ensureDirectoryReady() {
      if (App.directory) return true;
      if (App.savedDirHandle && typeof App.savedDirHandle.requestPermission === 'function') {
        const perm = await App.savedDirHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          App.directory = App.savedDirHandle;
          App.render();
          return true;
        }
      }
      return false;
    },

    async executeBatch({ rewind = false, pendingOnly = false, targetRecordId = null } = {}) {
      if (App.running) return;
      if (!App.browserMode() && !(await App.ensureDirectoryReady())) {
        App.setStatus('未选保存文件夹，请先点「选择目录」');
        return;
      }
      if (!navigator.locks) {
        App.setStatus('浏览器不支持跨标签保护锁，请使用新版 Chrome/Edge');
        return;
      }

      await navigator.locks.request(CONFIG.GLOBAL_LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) {
          App.setStatus('其他 X 标签页正在运行；为防触发限流，请等另一标签暂停或结束');
          return;
        }

        Store.flushCommit();
        App.state = Store.load(App.ctx.storageScope).state;
        App.origCache = Store.loadOrigCache(App.ctx.owner);
        App.running = true;
        App.ctrl = new RunController(App.ctx, { allowAnyXPage: pendingOnly });
        App.historyPage = 0;

        const limit = App.batchLimit();
        const previous = App.state.lastRun;
        const resume = !rewind && !pendingOnly && !targetRecordId && previous?.mode === 'process' && ['running', 'stopped'].includes(previous.status);
        App.batch = resume
          ? [...new Set(previous.ids || [])].filter(id => App.state.records[id]).slice(0, limit)
          : [];

        const settleMs = App.ctx.kind === 'profile' ? CONFIG.PROFILE_SCROLL_SETTLE_MS : CONFIG.SCROLL_SETTLE_MS;
        const scrollTracker = new ScrollTracker(settleMs);
        let lastPostAt = Number(App.state.lastPostAt) || 0;
        let activeRecord = null;
        let deferredBatch = false;
        let historicalDrainDone = false;

        if (!targetRecordId) {
          App.state.lastRun = {
            mode: pendingOnly ? 'pending' : 'process',
            startedAt: resume ? previous.startedAt : new Date().toISOString(),
            ids: [...App.batch],
            status: 'running',
            message: pendingOnly ? '补下待处理' : (resume ? '继续本批' : '开始'),
          };
          App.commitState({ immediate: true, syncBackup: false });
        }
        App.render();

        try {
          // 照片网格启动时等待 Relay/Redux 就绪，防止把多图贴误降级为单图
          if (!pendingOnly && !targetRecordId && App.isUsingPhotoGrid() && !XStore.hasStore()) {
            App.setStatus('等待页面多图数据加载...');
            await XStore.ensureReady(App.ctrl, 2000);
          }

          if (targetRecordId) {
            const rec = App.state.records[targetRecordId];
            if (!rec) throw new Error('未找到该记录');
            activeRecord = rec;
            let post = null;
            if (!App.isUsingPhotoGrid() && Scanner.findArticle(rec.id)) {
              const settled = await PageActions.waitForCompleteMedia(rec.id, App.includeQuoted(), App.ctrl);
              if (settled?.id === rec.id) Store.rememberPost(rec, settled);
            }
            post = Store.savedPost(rec);
            if (!post) throw Utils.postError('该贴文暂无可用图片快照，且不在当前视区；请滚动到该贴后再点处理，或点「跳过」');
            App.setStatus(`单独处理 @${rec.author} (${rec.id})...`);
            await App.processPost(post, rec, App.ctrl);
            rec.postFailure = false;
            rec.lastError = '';
            rec.counted = true;
            rec.lastVisit = new Date().toISOString();
            Store.touchRecord(rec);
            activeRecord = null;
            App.message = `单条处理完成：@${rec.author} · ${rec.outcome}`;
            return;
          }

          if (pendingOnly) {
            const queue = Object.values(App.state.records)
              .filter(r => !r.done && !Store.pendingCheck(r) && Store.snapshotReady(r))
              .sort((a, b) => Store.activityTime(b) - Store.activityTime(a));
            if (!queue.length) {
              App.message = '没有可直接补下的就绪待处理记录（无快照的旧待处理可点「清理无效待处理」或回页首补查）';
              return;
            }
            let doneNum = 0;
            for (const rec of queue) {
              App.ctrl.guard();
              if (doneNum >= limit) break;
              const postGap = App.postGapMs();
              const waitMs = Math.max(0, lastPostAt + postGap - Date.now());
              if (waitMs > 0) await App.ctrl.wait(waitMs);
              App.ctrl.guard();
              lastPostAt = Date.now();
              App.state.lastPostAt = lastPostAt;

              activeRecord = rec;
              const resuming = App.priorPostFailure(rec);
              App.setStatus(`补下待处理 ${doneNum + 1}/${Math.min(queue.length, limit)} · @${rec.author}`);
              try {
                let post = null;
                if (!App.isUsingPhotoGrid() && Scanner.findArticle(rec.id)) {
                  const settled = await PageActions.waitForCompleteMedia(rec.id, App.includeQuoted(), App.ctrl);
                  if (settled?.id === rec.id) Store.rememberPost(rec, settled);
                }
                post = Store.savedPost(rec);
                if (!post) throw Utils.postError('快照已失效');
                await App.processPost(post, rec, App.ctrl);
                rec.postFailure = false;
                rec.lastError = '';
                rec.counted = true;
                rec.lastVisit = new Date().toISOString();
                Store.touchRecord(rec);
                doneNum++;
              } catch (e) {
                App.ctrl.guard();
                if (!App.recordFailure(rec, e, resuming)) throw e;
                doneNum++;
              }
              activeRecord = null;
              App.commitState({ clearPreImport: true });
              App.scheduleRender();
            }
            App.message = `补下待处理完成：本次处理 ${doneNum} 条`;
            return;
          }

          if (rewind) {
            App.setStatus('回到页首补查...');
            window.scrollTo({ top: 0, behavior: 'instant' });
            await App.ctrl.wait(settleMs);
            scrollTracker.reset();
          }

          while (true) {
            App.ctrl.guard();
            const entries = App.scanVisible();
            scrollTracker.observe(entries);

            const needsWork = r => !r.done && !Store.pendingCheck(r);
            if (App.batch.length >= limit && !App.batch.some(id => needsWork(App.state.records[id]))) {
              App.message = `本批 ${limit} 贴完成`;
              break;
            }

            let next = App.nextQueued(entries, { allowHistoricalSnapshots: false });
            if (!next && App.batch.length >= limit) {
              deferredBatch = true;
              App.state.lastRun.deferredIds = App.batch.filter(id => needsWork(App.state.records[id]));
              App.message = `本批已满额（${App.state.lastRun.deferredIds.length} 条离屏待补查）`;
              break;
            }

            if (!next) {
              App.setStatus(`自动滚动查找中 · 本批 ${App.batch.length}/${limit} 贴`);
              const { stopReason } = await scrollTracker.advance(App.ctrl, App.setStatus);
              if (stopReason) {
                // 到达列表底部后，自动把历史积压且快照就绪的「待处理」顺带补下，避免一直挂着不处理
                const histNext = !historicalDrainDone ? App.nextQueued([], { allowHistoricalSnapshots: true }) : null;
                if (histNext) {
                  next = histNext;
                } else {
                  App.message = stopReason;
                  break;
                }
              } else {
                continue;
              }
            }

            scrollTracker.stallRounds = 0;
            scrollTracker.lockedRounds = 0;

            const postGap = App.postGapMs();
            const waitMs = Math.max(0, lastPostAt + postGap - Date.now());
            if (waitMs > 0) await App.ctrl.wait(waitMs);
            App.ctrl.guard();
            lastPostAt = Date.now();
            App.state.lastPostAt = lastPostAt;

            const { record, entry } = next;
            activeRecord = record;
            const resuming = App.priorPostFailure(record);
            if (!App.batch.includes(record.id)) App.batch.push(record.id);
            App.message = `处理 ${App.batch.length}/${limit} · @${record.author}${next.fromHistory ? ' [补待处理]' : ''}`;
            App.setTabTitle(`${App.batch.length}/${limit}`);
            App.updateRunProgress('running');
            App.renderStatus();

            try {
              let post = null;
              if (App.isUsingPhotoGrid()) {
                post = entry?.post || Store.savedPost(record);
              } else {
                const settled = await PageActions.waitForCompleteMedia(record.id, App.includeQuoted(), App.ctrl);
                if (settled?.id === record.id) Store.rememberPost(record, settled);
                post = Store.savedPost(record);
              }
              if (!post) throw Utils.postError('原帖已被回收，继续后重试');
              const procRes = await App.processPost(post, record, App.ctrl);
              if (procRes?.vanishedOnUnlike) scrollTracker.onItemRemoved();
              record.postFailure = false;
              record.lastError = '';
              record.counted = true;
              record.lastVisit = new Date().toISOString();
              Store.touchRecord(record);
            } catch (e) {
              App.ctrl.guard();
              if (!App.recordFailure(record, e, resuming)) throw e;
              App.message = `${record.id} 连续失败3次，已跳过`;
            }

            activeRecord = null;
            App.commitState({ clearPreImport: true });
            App.scheduleRender();
          }
        } catch (e) {
          App.message =
            activeRecord?.lastError === e.message && activeRecord.outcome?.startsWith('暂停：')
              ? activeRecord.outcome
              : e.message;
        } finally {
          if (!targetRecordId && !pendingOnly) {
            const allDone =
              App.batch.length >= limit &&
              App.batch.every(id => {
                const r = App.state.records[id];
                return r?.done || Store.pendingCheck(r);
              });
            App.updateRunProgress(allDone ? 'completed' : deferredBatch ? 'completed-with-pending' : 'stopped');
          }
          App.running = false;
          App.ctrl?.destroy();
          App.ctrl = null;
          App.restoreTabTitle();
          App.commitState({ immediate: true, syncBackup: true });
          App.render();
        }
      });
    },

    cleanStalePending() {
      if (App.running || !App.state) return;
      const stale = Object.values(App.state.records).filter(r => {
        if (r.done || Store.pendingCheck(r) || (r.files && r.files.length > 0)) return false;
        const p = Store.savedPost(r);
        // 无快照，或快照明确无图（如逛主页时扫到的纯文字帖）
        return !p || ((p.images?.length || 0) === 0 && (p.quotedImages?.length || 0) === 0 && !p.hasOwnSensitiveOverlay && !p.hasQuotedSensitiveOverlay);
      });
      if (!stale.length) {
        App.setStatus('没有可清理的无图/无快照僵尸待处理记录（有图待处理请点「补下待处理」）');
        return;
      }
      const ok = window.confirm(
        `发现 ${stale.length} 条无图或无图片快照的旧「待处理」记录（多为早期或路过主页时扫到的纯文字/已失效帖）。\n\n将它们标记为「跳过：无图/过期清理」以清零无效待处理，是否继续？（不删任何已下文件）`
      );
      if (!ok) return;
      for (const r of stale) {
        r.done = true;
        r.counted = true;
        r.skippedMedia = 'stale-clean';
        r.outcome = '跳过：无图/过期清理';
        Store.touchRecord(r);
      }
      App.commitState({ immediate: true, syncBackup: true });
      App.message = `已清理 ${stale.length} 条无效待处理记录`;
      App.render();
    },

    cleanupStorage() {
      if (App.running || !App.ctx || !App.state) return;
      const passive = Store.scanPassiveProfileCaches(App.ctx.owner);
      let compacted = 0;
      for (const rec of Object.values(App.state.records)) {
        if (Store.compactRecord(rec)) compacted++;
      }
      if (!passive.profiles && !compacted) {
        App.setStatus('存储已很精简：无空白路过主页缓存，也无可压缩快照');
        return;
      }
      const mb = (passive.approxBytes / (1024 * 1024)).toFixed(2);
      const ok = window.confirm(
        `存储体检结果：\n` +
        `• 纯路过空白主页缓存：${passive.profiles} 个主页（${passive.keys.length} 个键，约 ${mb} MB，均 0 已完成、0 已存图）\n` +
        `• 当前库可瘦身快照：${compacted} 条已完成记录的冗余临时快照\n\n` +
        `确认清理以显著降低 CPU 与内存占用吗？（所有已下载记录与原图信息 100% 保留）`
      );
      if (!ok) return;
      const deleted = Store.deleteStorageKeys(passive.keys);
      App.commitState({ immediate: true, syncBackup: true });
      App.message = `存储瘦身完成：清理 ${passive.profiles} 个空白主页（${deleted} 键，约 ${mb} MB），压缩 ${compacted} 条快照`;
      App.render();
    },

    async upgradeLowResInDirectory() {
      if (App.running) return;
      if (!(await App.ensureDirectoryReady())) {
        App.setStatus('请先点「选择目录」（如 X_liked），再升级低清图');
        return;
      }
      if (!navigator.locks) {
        App.setStatus('浏览器不支持跨标签保护锁');
        return;
      }

      await navigator.locks.request(CONFIG.GLOBAL_LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) {
          App.setStatus('另一标签页正在运行任务，请先暂停再升级目录');
          return;
        }

        App.state = Store.load(App.ctx.storageScope).state;
        App.origCache = Store.loadOrigCache(App.ctx.owner);
        App.running = true;
        App.ctrl = new RunController(App.ctx, { allowAnyXPage: true });
        App.render();

        const includeMissing = App.includeMissingUpgrade();
        const stats = {
          total: 0, checked: 0, upgraded: 0, alreadyOrig: 0,
          restored: 0, skipped404: 0, skipped403: 0, skippedDmca: 0, ignoredNonX: 0, corruptSkipped: 0,
        };
        const SKIP_STATUSES = new Set(['404', '403', '451', '400', '415', '422']);
        let consecutiveBlocked = 0;
        let canaryUrl = '';
        for (const [mid, info] of Object.entries(App.origCache)) {
          if (info && typeof info === 'object' && info.status === 'orig') {
            canaryUrl = MediaURL.build(mid, 'jpg', 'orig');
            break;
          }
        }
        const bumpSkippedStat = statusStr => {
          if (statusStr === '403') stats.skipped403++;
          else if (statusStr === '451') stats.skippedDmca++;
          else stats.skipped404++;
        };
        const checkCanaryOnBlock = async code => {
          consecutiveBlocked++;
          if (consecutiveBlocked < CONFIG.CONSECUTIVE_403_CANARY_THRESHOLD) return;
          if (!canaryUrl) {
            throw new Error(`连续 ${consecutiveBlocked} 张遇到受限/异常 (HTTP ${code})，为防风控已自动暂停`);
          }
          App.setStatus(`连续 ${consecutiveBlocked} 张受限/异常，正在探针验证是否为全局限流...`);
          const probeCode = await Downloader.probeStatus(canaryUrl, App.ctrl);
          if (probeCode === 200) {
            consecutiveBlocked = 0;
            return;
          }
          throw new Error(`CDN 探针返回 HTTP ${probeCode}（疑似全局限流或网络劫持），已自动暂停保护，进度已保存`);
        };

        try {
          App.setStatus('正在清点目录中的图片文件...');
          const dbFilesByMid = new Map();
          for (const rec of Object.values(App.state.records)) {
            for (const f of rec.files || []) {
              const p = MediaURL.parse(f.downloadedURL || f.url);
              if (!p) continue;
              if (!dbFilesByMid.has(p.id)) dbFilesByMid.set(p.id, []);
              dbFilesByMid.get(p.id).push({ rec, file: f, format: p.format });
            }
          }

          const knownMids = new Set(dbFilesByMid.keys());
          const dirMediaNames = [];
          const dirMediaSet = new Set();
          let enumCount = 0;

          for await (const [name, handle] of App.directory.entries()) {
            App.ctrl.guard();
            if (handle.kind !== 'file') continue;
            enumCount++;
            if (enumCount % 200 === 0) App.setStatus(`正在清点目录... 已扫描 ${enumCount} 个文件`);
            const mid = MediaURL.looksLikeXMediaFile(name, knownMids);
            if (!mid) {
              if (/\.jpe?g$/i.test(name)) stats.ignoredNonX++;
              continue;
            }
            dirMediaNames.push({ name, mediaId: mid });
            dirMediaSet.add(mid);
          }

          const missingList = [];
          if (includeMissing) {
            for (const [mid, refs] of dbFilesByMid.entries()) {
              if (!dirMediaSet.has(mid)) missingList.push({ mediaId: mid, refs });
            }
          }

          stats.total = dirMediaNames.length + missingList.length;
          if (!stats.total) {
            App.message = `未找到待核查的 X 图片（忽略非 X 命名 ${stats.ignoredNonX} 个）`;
            return;
          }

          if (includeMissing && missingList.length > 0) {
            const ok = window.confirm(
              `即将核查目录内 ${dirMediaNames.length} 张已有图，并从历史记录补下 ${missingList.length} 张目录中缺失的图片（包含你可能手动删除或改名移走的图片）。\n\n确认继续吗？（随时可点暂停，下次自动续跑）`
            );
            if (!ok) {
              App.message = '已取消升级任务';
              return;
            }
          }

          let dirtyCounter = 0;

          for (const item of dirMediaNames) {
            App.ctrl.guard();
            stats.checked++;

            const local = await Downloader.readLocalFileInfo(App.directory, item.name);
            if (!local.exists) continue;
            if (!local.validJpeg) {
              stats.corruptSkipped++;
              continue;
            }

            const cached = App.origCache[item.mediaId];
            if (cached && typeof cached === 'object') {
              if (cached.status === 'orig' && cached.size === local.size) {
                stats.alreadyOrig++;
                if (stats.checked % 100 === 0) {
                  App.setStatus(`已跳过缓存 ${stats.checked}/${stats.total} · 已升级 ${stats.upgraded} · 原图 ${stats.alreadyOrig}`);
                }
                continue;
              }
              if (
                SKIP_STATUSES.has(cached.status) &&
                Date.now() - (cached.checkedAt || 0) < CONFIG.ORIG_404_TTL_MS
              ) {
                bumpSkippedStat(cached.status);
                continue;
              }
            }

            const refs = dbFilesByMid.get(item.mediaId) || [];
            const preferFmt = refs.some(x => x.format === 'png') ? 'png' : 'jpg';
            const img = {
              url: MediaURL.build(item.mediaId, preferFmt, 'orig'),
              sources: [MediaURL.build(item.mediaId, preferFmt, 'orig')],
              file: item.name,
            };

            const skippedTotal = stats.skipped403 + stats.skippedDmca + stats.skipped404;
            App.setStatus(`升级核查 ${stats.checked}/${stats.total} · 升级 ${stats.upgraded} · 跳过 ${skippedTotal} · ${item.name}`, `升级 ${stats.checked}/${stats.total}`);

            let fetched;
            try {
              fetched = await Downloader.fetchBest(img, '', App.ctrl, { cdnGapMs: CONFIG.UPGRADE_CDN_GAP_MS });
              consecutiveBlocked = 0;
              canaryUrl = fetched.url;
            } catch (e) {
              if (e.imageMissing) {
                const codeStr = String(e.httpStatus || 404);
                bumpSkippedStat(codeStr);
                App.origCache[item.mediaId] = { status: codeStr, checkedAt: Date.now() };
                dirtyCounter++;
                if (codeStr === '404') consecutiveBlocked = 0;
                else await checkCanaryOnBlock(codeStr);
                if (dirtyCounter >= 10) {
                  Store.saveOrigCache(App.ctx.owner, App.origCache);
                  dirtyCounter = 0;
                }
                continue;
              }
              throw e;
            }

            const oldPx = (local.dims?.width || 0) * (local.dims?.height || 0);
            const newPx = (fetched.dims?.width || 0) * (fetched.dims?.height || 0);
            const wasNonOrigInDb = refs.some(x => !x.file.origVerified && !MediaURL.isOrigURL(x.file.downloadedURL || ''));
            const shouldReplace =
              (newPx > oldPx && newPx > 0) ||
              (newPx === oldPx && newPx > 0 && wasNonOrigInDb && fetched.bytes.byteLength > local.size * 1.05);

            if (shouldReplace) {
              const savedSize = await Downloader.writeFileAtomic(App.directory, item.name, fetched.bytes);
              stats.upgraded++;
              App.origCache[item.mediaId] = {
                status: 'orig', w: fetched.dims?.width || 0, h: fetched.dims?.height || 0,
                size: savedSize, checkedAt: Date.now(),
              };
              for (const r of refs) {
                r.file.downloadedURL = fetched.url;
                r.file.url = MediaURL.originalPreferred(fetched.url) || fetched.url;
                if (fetched.dims) { r.file.width = fetched.dims.width; r.file.height = fetched.dims.height; }
                r.file.bytes = savedSize;
                r.file.origVerified = true;
                r.file.localExisting = false;
                r.rec.imageLink = fetched.url;
                Store.touchRecord(r.rec);
              }
            } else {
              stats.alreadyOrig++;
              App.origCache[item.mediaId] = {
                status: 'orig', w: local.dims?.width || 0, h: local.dims?.height || 0,
                size: local.size, checkedAt: Date.now(),
              };
              for (const r of refs) {
                r.file.origVerified = true;
                r.file.localExisting = false;
                if (local.dims && !r.file.width) { r.file.width = local.dims.width; r.file.height = local.dims.height; }
                Store.touchRecord(r.rec);
              }
            }

            dirtyCounter++;
            if (dirtyCounter >= 10) {
              Store.saveOrigCache(App.ctx.owner, App.origCache);
              App.commitState({ clearPreImport: true });
              dirtyCounter = 0;
            }
          }

          for (const item of missingList) {
            App.ctrl.guard();
            stats.checked++;
            const cached = App.origCache[item.mediaId];
            if (
              SKIP_STATUSES.has(cached?.status) &&
              Date.now() - (cached.checkedAt || 0) < CONFIG.ORIG_404_TTL_MS
            ) {
              bumpSkippedStat(cached.status);
              continue;
            }

            const fileName = `${item.mediaId}.jpg`;
            const preferFmt = item.refs.some(x => x.format === 'png') ? 'png' : 'jpg';
            const img = {
              url: MediaURL.build(item.mediaId, preferFmt, 'orig'),
              sources: [MediaURL.build(item.mediaId, preferFmt, 'orig')],
              file: fileName,
            };

            App.setStatus(`补下缺失原图 ${stats.checked}/${stats.total} · 已补 ${stats.restored} · ${fileName}`);
            try {
              const fetched = await Downloader.fetchBest(img, '', App.ctrl, { cdnGapMs: CONFIG.UPGRADE_CDN_GAP_MS });
              consecutiveBlocked = 0;
              canaryUrl = fetched.url;
              const savedSize = await Downloader.writeFileAtomic(App.directory, fileName, fetched.bytes);
              stats.restored++;
              App.origCache[item.mediaId] = {
                status: 'orig', w: fetched.dims?.width || 0, h: fetched.dims?.height || 0,
                size: savedSize, checkedAt: Date.now(),
              };
              for (const r of item.refs) {
                r.file.downloadedURL = fetched.url;
                r.file.url = MediaURL.originalPreferred(fetched.url) || fetched.url;
                if (fetched.dims) { r.file.width = fetched.dims.width; r.file.height = fetched.dims.height; }
                r.file.bytes = savedSize;
                r.file.origVerified = true;
                r.file.localExisting = false;
                r.rec.imageLink = fetched.url;
                Store.touchRecord(r.rec);
              }
              dirtyCounter++;
              if (dirtyCounter >= 10) {
                Store.saveOrigCache(App.ctx.owner, App.origCache);
                App.commitState({ clearPreImport: true });
                dirtyCounter = 0;
              }
            } catch (e) {
              if (e.imageMissing) {
                const codeStr = String(e.httpStatus || 404);
                bumpSkippedStat(codeStr);
                App.origCache[item.mediaId] = { status: codeStr, checkedAt: Date.now() };
                dirtyCounter++;
                if (codeStr === '404') consecutiveBlocked = 0;
                else await checkCanaryOnBlock(codeStr);
                if (dirtyCounter >= 10) {
                  Store.saveOrigCache(App.ctx.owner, App.origCache);
                  dirtyCounter = 0;
                }
                continue;
              }
              throw e;
            }
          }

          const parts = [`升级完成：替换高清原图 ${stats.upgraded} 张`, `已是原图 ${stats.alreadyOrig} 张`];
          if (stats.restored) parts.push(`补下缺失 ${stats.restored} 张`);
          if (stats.skipped403) parts.push(`受限/403 保留旧图 ${stats.skipped403} 张`);
          if (stats.skippedDmca) parts.push(`下架/DMCA 保留旧图 ${stats.skippedDmca} 张`);
          if (stats.skipped404) parts.push(`失效/404 保留旧图 ${stats.skipped404} 张`);
          if (stats.corruptSkipped) parts.push(`损坏跳过 ${stats.corruptSkipped} 张`);
          if (stats.ignoredNonX) parts.push(`忽略非X文件 ${stats.ignoredNonX} 个`);
          App.message = parts.join(' · ');
        } catch (e) {
          const skippedTotal = stats.skipped403 + stats.skippedDmca + stats.skipped404;
          App.message = `${e.message}（已升级 ${stats.upgraded} · 跳过 ${skippedTotal} · 核查 ${stats.checked}/${stats.total}，下次自动续跑）`;
        } finally {
          Store.saveOrigCache(App.ctx.owner, App.origCache);
          App.commitState({ immediate: true, syncBackup: true });
          App.running = false;
          App.ctrl?.destroy();
          App.ctrl = null;
          App.restoreTabTitle();
          App.render();
        }
      });
    },

    async recheckFollowAndUnlike() {
      if (App.running || App.ctx.kind !== 'likes') return;
      if (!navigator.locks) {
        App.setStatus('浏览器不支持跨标签保护锁');
        return;
      }

      await navigator.locks.request(CONFIG.GLOBAL_LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) {
          App.setStatus('其他 X 标签页正在运行，请先暂停另一标签');
          return;
        }

        Store.flushCommit();
        App.state = Store.load(App.ctx.storageScope).state;
        App.running = true;
        App.ctrl = new RunController(App.ctx);
        const limit = App.batchLimit();
        const scrollTracker = new ScrollTracker(CONFIG.SCROLL_SETTLE_MS);
        const checkedIds = new Set();
        const authorCache = new Map();
        let unlikedCount = 0;
        let checkedCount = 0;
        let unknownStreak = 0;
        let lastAuthorCheckAt = 0;
        App.render();

        try {
          while (checkedCount < limit) {
            App.ctrl.guard();
            const entries = App.scanVisible();
            scrollTracker.observe(entries);

            const sorted = [...entries].sort(
              (a, b) => a.node.getBoundingClientRect().top - b.node.getBoundingClientRect().top
            );
            const incQuoted = App.includeQuoted();
            const now = Date.now();

            const candidate = sorted.find(({ post }) => {
              if (checkedIds.has(post.id)) return false;
              if (post.author.toLowerCase() === App.ctx.owner.toLowerCase()) return false;
              const rec = App.state.records[post.id];
              if (!rec || !rec.done || Store.pendingCheck(rec)) return false;
              if (!rec.files?.length || rec.missing || rec.hasVideo || post.hasVideo) return false;
              if (incQuoted && (rec.hasQuotedVideo || post.hasQuotedVideo)) return false;
              if (['mixed', 'mixed-saved', 'video', 'quoted-video'].includes(rec.skippedMedia)) return false;
              if (/取消点赞|已未点赞/.test(rec.outcome || '')) return false;
              if (!post.liked) return false;
              if (rec.follow === 'not-following' && rec.lastFollowRecheckAt) {
                const age = now - (Date.parse(rec.lastFollowRecheckAt) || 0);
                if (age >= 0 && age < CONFIG.FOLLOW_RECHECK_COOLDOWN_MS) return false;
              }
              return true;
            });

            if (!candidate) {
              App.setStatus(`复检滚动中 · 已查 ${checkedCount} · 新取赞 ${unlikedCount}`);
              const { stopReason } = await scrollTracker.advance(App.ctrl, App.setStatus);
              if (stopReason) {
                App.message = `复检结束（${stopReason}）：核查 ${checkedCount} 贴，新取消点赞 ${unlikedCount} 贴`;
                break;
              }
              continue;
            }

            const { post, node } = candidate;
            const rec = App.state.records[post.id];
            const authorKey = rec.author.toLowerCase();
            checkedIds.add(post.id);
            checkedCount++;

            node.scrollIntoView({ block: 'center', behavior: 'instant' });
            await App.ctrl.wait(180);

            let latestFollow = authorCache.get(authorKey);
            if (!latestFollow) {
              const gap = Math.max(0, lastAuthorCheckAt + CONFIG.FOLLOW_RECHECK_AUTHOR_GAP_MS - Date.now());
              if (gap > 0) await App.ctrl.wait(gap);
              App.setStatus(`复检关注 ${checkedCount}/${limit} · @${rec.author}`);
              latestFollow = await PageActions.checkFollowStatus(post.id, rec.author, App.ctrl);
              lastAuthorCheckAt = Date.now();
              authorCache.set(authorKey, latestFollow);
            } else {
              App.setStatus(`复检 ${checkedCount}/${limit} · @${rec.author}（同作者复用）`);
            }

            rec.follow = latestFollow;
            rec.lastFollowRecheckAt = new Date().toISOString();
            Store.touchRecord(rec);

            if (latestFollow === 'unknown') {
              unknownStreak++;
              if (unknownStreak >= 5) {
                throw new Error('连续 5 次未能识别菜单中的关注项，请确认 X 界面语言为中/英/日/韩文');
              }
            } else {
              unknownStreak = 0;
            }

            if (latestFollow === 'following') {
              const res = await PageActions.unlikePost(post, rec, App.state, App.ctx.storageScope, App.ctrl, App.setStatus, '复检已取消点赞');
              if (res?.status === 'unliked') {
                unlikedCount++;
                App._unlikeBarDismissed = false;
                if (res.vanished) scrollTracker.onItemRemoved();
              } else if (res?.status === 'already-unliked') {
                rec.outcome = '已保存（原帖已未点赞）';
                Store.touchRecord(rec);
              }
            }
            App.setTabTitle(`复检 ${checkedCount}/${limit}`);
            App.commitState({ clearPreImport: true });
            App.scheduleRender();
          }

          if (checkedCount >= limit) {
            App.message = `本轮复检完成：核查 ${checkedCount} 贴，新取消点赞 ${unlikedCount} 贴`;
          }
        } catch (e) {
          App.message = `${e.message}（本次已查 ${checkedCount} · 取赞 ${unlikedCount}）`;
        } finally {
          App.running = false;
          App.ctrl?.destroy();
          App.ctrl = null;
          App.restoreTabTitle();
          App.commitState({ immediate: true, syncBackup: true });
          App.render();
        }
      });
    },

    async testSingle() {
      if (App.running) return;
      if (!App.browserMode() && !(await App.ensureDirectoryReady())) {
        App.setStatus('未选保存文件夹，请先点「选择目录」');
        return;
      }
      if (!navigator.locks) {
        App.setStatus('浏览器不支持跨标签保护锁');
        return;
      }

      await navigator.locks.request(CONFIG.GLOBAL_LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) {
          App.setStatus('其他 X 标签页正在运行');
          return;
        }
        App.running = true;
        App.ctrl = new RunController(App.ctx);
        App.render();

        try {
          App.ctrl.guard();
          if (App.isUsingPhotoGrid() && !XStore.hasStore()) {
            App.setStatus('等待页面多图数据加载...');
            await XStore.ensureReady(App.ctrl, 2000);
          }
          const entries = App.scanVisible();
          const incQuoted = App.includeQuoted();
          const getImgs = post => (incQuoted ? [...post.images, ...(post.quotedImages || [])] : post.images);
          const entry =
            entries.find(({ post }) => getImgs(post).some(i => !Store.completedImage(App.state.records[post.id], i))) ||
            entries.find(({ post }) => getImgs(post).length);
          if (!entry) throw new Error('当前视区未找到可测试的静态图片');

          const record = App.state.records[entry.post.id];
          const imgs = getImgs(entry.post);
          const img = imgs.find(i => !Store.completedImage(record, i)) || imgs[0];

          App.setStatus(`测试下载原图 ${img.file}...`);
          const res = await Downloader.saveImage(img, {
            directory: App.directory,
            browserMode: App.browserMode(),
            manualInput: App.manualLink(),
            ctrl: App.ctrl,
          });
          if (!res.skippedExisting) {
            record.imageLink = img.downloadedURL || img.url;
          }
          if (!Store.completedImage(record, img)) {
            record.files.push({
              index: img.index,
              url: img.url,
              downloadedURL: res.skippedExisting ? '' : (img.downloadedURL || img.url),
              file: img.file,
              width: img.width,
              height: img.height,
              bytes: img.bytes,
              localExisting: Boolean(res.skippedExisting),
              origVerified: Boolean(!res.skippedExisting && img.origVerified),
              completedAt: new Date().toISOString(),
            });
          }
          if (!res.skippedExisting && img.origVerified && img.bytes) {
            App.origCache[MediaURL.mediaId(img.url)] = {
              status: 'orig', w: img.width || 0, h: img.height || 0, size: img.bytes, checkedAt: Date.now(),
            };
            Store.saveOrigCache(App.ctx.owner, App.origCache);
          }
          const dimText = img.width && img.height ? ` ${img.width}×${img.height}` : '';
          const sizeText = img.bytes ? ` · ${Utils.formatBytes(img.bytes)}` : '';
          Store.touchRecord(record);
          App.message = res.skippedExisting
            ? `目录已有未覆盖：${img.file}${dimText}${sizeText}（如需替换原图可用“升级目录低清图”）`
            : `测试成功：${img.file}${dimText}${sizeText}`;
        } catch (e) {
          App.message = e.message;
        } finally {
          App.running = false;
          App.ctrl?.destroy();
          App.ctrl = null;
          App.restoreTabTitle();
          App.commitState({ immediate: true, syncBackup: true });
          App.render();
        }
      });
    },

    async chooseDirectory() {
      if (typeof window.showDirectoryPicker !== 'function') {
        throw new Error('当前浏览器不支持选文件夹，可在“更多”中改用浏览器下载');
      }
      if (!App.directory && App.savedDirHandle && typeof App.savedDirHandle.requestPermission === 'function') {
        try {
          const perm = await App.savedDirHandle.requestPermission({ mode: 'readwrite' });
          if (perm === 'granted') {
            App.directory = App.savedDirHandle;
            App.message = `已恢复目录授权：${App.directory.name}`;
            App.render();
            return;
          }
        } catch {}
      }
      App.directory = await window.showDirectoryPicker({ mode: 'readwrite', id: 'x-liked-images' });
      App.savedDirHandle = App.directory;
      await DirVault.save(App.ctx.owner.toLowerCase(), App.directory);
      App.message = `保存目录：${App.directory.name}`;
      App.render();
    },

    async initSavedDirectory(owner) {
      const handle = await DirVault.load(owner.toLowerCase());
      if (!handle) return;
      App.savedDirHandle = handle;
      try {
        if (typeof handle.queryPermission === 'function') {
          const perm = await handle.queryPermission({ mode: 'readwrite' });
          if (perm === 'granted') App.directory = handle;
        }
      } catch {}
      App.render();
    },

    requestPause() {
      if (!App.running || !App.ctrl) return;
      App.ctrl.abort();
      App.setStatus('正在停止...');
    },

    requeueSkippedMixed() {
      let count = 0;
      for (const rec of Object.values(App.state.records)) {
        if (rec.skippedMedia === 'mixed' && rec.done) {
          rec.done = false;
          rec.skippedMedia = '';
          rec.outcome = '待补下混合贴图';
          Store.touchRecord(rec);
          count++;
        }
      }
      App.commitState({ clearPreImport: true, immediate: true });
      App.message = count
        ? `已将 ${count} 条旧混合贴重新入队；可直接点「补下待处理」或「开始/继续」`
        : '没有历史被跳过的图文混合贴';
      App.render();
    },

    render() {
      if (!App.root || !App.state || !App.ctx) return;
      App._lastFullRenderAt = Date.now();
      const r = App.root;
      const card = r.querySelector('details.card');

      r.querySelector('#panelTitle').textContent = App.ctx.title;
      r.querySelector('#ownerTag').textContent = App.ctx.subtitle;
      App.renderStatus();

      // 面板折叠时跳过统计与表格重绘，避免闲置/逛主页时无谓消耗 CPU
      if (card && !card.open) return;

      const records = Object.values(App.state.records);
      let finished = 0;
      let pending = 0;
      let pendingReady = 0;
      let needCheck = 0;
      let totalFiles = 0;
      const uniqueMids = new Set();
      for (const x of records) {
        if (x.done) finished++;
        else if (Store.pendingCheck(x)) needCheck++;
        else {
          pending++;
          if (Store.snapshotReady(x)) pendingReady++;
        }
        if (x.files?.length) {
          totalFiles += x.files.length;
          for (const f of x.files) if (f.file) uniqueMids.add(f.file);
        }
      }

      const limit = App.batchLimit();
      const displayBatch = App.batch.length ? App.batch : (App.state.lastRun?.ids || []);
      const last = App.state.lastRun;
      const isLikes = App.ctx.kind === 'likes';

      const statsParts = [
        `本批 ${displayBatch.length}/${limit} 贴`,
        `完成 ${finished}/${records.length}`,
        `图 ${uniqueMids.size || totalFiles}`,
        `待处理 ${pending}${pendingReady ? `(就绪${pendingReady})` : ''}`,
      ];
      if (needCheck) statsParts.push(`待核实 ${needCheck}`);
      if (isLikes && App.state.archive) statsParts.push(`参考总数 ${App.state.archive.count}`);
      const statsEl = r.querySelector('#stats');
      statsEl.textContent = statsParts.join(' · ');
      statsEl.title = `每批上限 ${limit} 贴（可在更多选项调整） · 总存图引用 ${totalFiles} 张 / 去重 ${uniqueMids.size} 张`;

      const hintEl = r.querySelector('#modeHint');
      if (App.ctx.kind === 'profile') {
        const tilesCount = Scanner.scopedMediaTiles().length;
        const articlesCount = Scanner.scopedArticles().length;
        if (App.ctx.subMode === 'video-feed' || (App.ctx.subMode === 'media-auto' && tilesCount === 0 && articlesCount > 0)) {
          hintEl.hidden = false;
          hintEl.textContent = '提示：当前在「视频」子页；如需下载照片与图视频混合贴，请切到「照片」标签。';
        } else if (App.isUsingPhotoGrid() && tilesCount > 0 && !XStore.hasStore()) {
          hintEl.hidden = false;
          hintEl.textContent = '提示：多图数据尚在初始化，点击「开始/继续」时会自动等待就绪；若仍无效建议改在「帖子」页下载。';
        } else {
          hintEl.hidden = true;
        }
      } else {
        hintEl.hidden = true;
      }

      const dirBtn = r.querySelector('#dirBtn');
      if (App.directory) {
        dirBtn.textContent = `目录: ${App.directory.name}`;
        dirBtn.title = '点击可更换保存目录';
      } else if (App.savedDirHandle) {
        dirBtn.textContent = `恢复目录: ${App.savedDirHandle.name}`;
        dirBtn.title = '点击一键恢复上次所选目录的写入授权';
      } else {
        dirBtn.textContent = '选择目录';
        dirBtn.title = '选择图片保存文件夹（如 X_liked）';
      }

      r.querySelector('#processBtn').textContent = ['completed', 'completed-with-pending'].includes(last?.status)
        ? '下一批'
        : '开始/继续';
      r.querySelector('#pauseBtn').disabled = !App.running;

      const cssW = LayoutManager.computeCssWidth(App.layoutPrefs.targetPx);
      r.querySelector('#wfHint').textContent = App.layoutPrefs.enabled
        ? `(CSS ${cssW}px @ ${Math.round(INITIAL_DPR * 100)}%)`
        : '(已关闭)';

      r.querySelector('#dbMeta').textContent = `进度记录正常（双份防丢 · 第 ${App.state.rev || 0} 次保存 · 后台保活: ${typeof Worker === 'function' ? (BgTimer.isWorkerActive() ? 'Worker 运行中' : 'Web Worker 就绪') : '标准定时器'}）`;
      const preInfo = Store.getPreImportInfo(App.ctx.storageScope);
      const undoBtn = r.querySelector('#undoImportBtn');
      if (undoBtn) {
        undoBtn.hidden = !preInfo;
        if (preInfo) undoBtn.title = `撤销上次导入，恢复到 ${preInfo.count} 条记录`;
      }

      // 刚取赞防消失回看条（仅喜欢页且有最近取赞记录时显示）
      const unlikedBar = r.querySelector('#recentUnlikeBar');
      if (unlikedBar) {
        const recent = isLikes && Array.isArray(App.state.recentUnliked) ? App.state.recentUnliked : [];
        if (isLikes && recent.length > 0 && !App._unlikeBarDismissed) {
          const latest = recent[0];
          unlikedBar.hidden = false;
          const postLink = unlikedBar.querySelector('#ruPostLink');
          postLink.href = latest.url;
          postLink.textContent = `@${latest.author}`;
          postLink.title = `${latest.id} · ${latest.authorName || latest.author}（点开原帖可重新点赞）`;
          const imgLink = unlikedBar.querySelector('#ruImgLink');
          if (MediaURL.parse(latest.imageLink)) {
            imgLink.hidden = false;
            imgLink.href = MediaURL.originalPreferred(latest.imageLink) || latest.imageLink;
          } else {
            imgLink.hidden = true;
          }
          unlikedBar.querySelector('#ruTag').textContent = latest.source === 'manual' ? '刚手动取赞：' : '刚自动取赞：';
          unlikedBar.querySelector('#ruCount').textContent = `近期 ${recent.length} 条`;
        } else {
          unlikedBar.hidden = true;
        }
      }

      r.querySelectorAll('[data-likes-only]').forEach(el => { el.hidden = !isLikes; });
      r.querySelectorAll('[data-profile-only]').forEach(el => { el.hidden = isLikes; });
      r.querySelectorAll('[data-run]').forEach(el => { el.disabled = App.running; });
      r.querySelector('#gap').disabled = App.running;
      r.querySelector('#batchLimit').disabled = App.running;
      r.querySelector('#autoUnlike').disabled = App.running;
      r.querySelector('#browserMode').disabled = App.running;
      r.querySelector('#includeQuoted').disabled = App.running;
      r.querySelector('#includeReposts').disabled = App.running;
      r.querySelector('#includeMissingUpgrade').disabled = App.running;

      const filtered = Store.historyRows(records, App.historyView, displayBatch, App.historySearch);
      const totalPages = Math.max(1, Math.ceil(filtered.length / CONFIG.PAGE_ROWS));
      App.historyPage = Math.max(0, Math.min(App.historyPage, totalPages - 1));
      const slice = filtered.slice(App.historyPage * CONFIG.PAGE_ROWS, (App.historyPage + 1) * CONFIG.PAGE_ROWS);

      r.querySelector('#pageInfo').textContent = `${filtered.length}条 ${App.historyPage + 1}/${totalPages}`;
      r.querySelector('#prevPage').disabled = App.historyPage === 0;
      r.querySelector('#nextPage').disabled = (App.historyPage + 1) * CONFIG.PAGE_ROWS >= filtered.length;

      const incQuoted = App.includeQuoted();
      const tbody = r.querySelector('tbody');
      const frag = document.createDocumentFragment();
      for (const rec of slice) {
        const tr = document.createElement('tr');

        const tdPost = document.createElement('td');
        tdPost.className = 'col-post';
        const aPost = document.createElement('a');
        aPost.href = rec.url;
        aPost.target = '_blank';
        aPost.rel = 'noopener noreferrer';
        aPost.textContent = `@${rec.author}`;
        aPost.title = `${rec.id} · ${rec.authorName || rec.author}`;
        tdPost.append(aPost);
        tr.append(tdPost);

        const tdFiles = document.createElement('td');
        tdFiles.className = 'col-files';
        const savedCnt = rec.files?.length || 0;
        const expectedCnt = Store.expectedImageCount(rec, incQuoted);
        const lastFile = rec.files?.at(-1);
        const dim = lastFile?.width && lastFile?.height ? `${lastFile.width}×${lastFile.height}` : '';
        tdFiles.textContent = (!rec.done || rec.missing) && expectedCnt > savedCnt
          ? `${savedCnt}/${expectedCnt}`
          : `${savedCnt}`;
        tdFiles.title = [dim, expectedCnt > savedCnt ? `已存 ${savedCnt} / 预计 ${expectedCnt} 张` : ''].filter(Boolean).join(' · ');
        const previewUrl = MediaURL.parse(rec.imageLink)
          ? rec.imageLink
          : (rec.mediaSnapshot?.images?.[0]?.url || rec.mediaSnapshot?.quotedImages?.[0]?.url || '');
        if (MediaURL.parse(previewUrl)) {
          const aImg = document.createElement('a');
          aImg.href = MediaURL.originalPreferred(previewUrl) || previewUrl;
          aImg.target = '_blank';
          aImg.rel = 'noopener noreferrer';
          aImg.className = 'mini-link';
          aImg.textContent = '原图';
          tdFiles.append(' ', aImg);
        }
        tr.append(tdFiles);

        const tdFollow = document.createElement('td');
        tdFollow.className = 'col-follow';
        const followMap = { following: '已关', 'not-following': '未关', unknown: '未知', profile: '主页', self: '本人' };
        tdFollow.textContent = followMap[rec.follow] || '-';
        tr.append(tdFollow);

        const tdOutcome = document.createElement('td');
        tdOutcome.className = 'col-outcome';
        const outcomeText = rec.outcome === '待处理' ? Store.queueLabel(rec) : rec.outcome;
        const span = document.createElement('span');
        span.textContent = outcomeText;
        tdOutcome.append(span);

        const addAction = (label, onClick) => {
          const btn = document.createElement('button');
          btn.className = 'mini-btn';
          btn.textContent = label;
          btn.disabled = App.running;
          btn.onclick = onClick;
          tdOutcome.append(' ', btn);
        };

        if (!rec.done && !Store.pendingCheck(rec) && Store.snapshotReady(rec)) {
          addAction('处理', () => {
            App.executeBatch({ targetRecordId: rec.id });
          });
        }
        if (rec.missing) {
          addAction('重查', () => {
            rec.done = false; rec.missing = false; rec.unavailableImages = []; rec.outcome = '待重查';
            Store.touchRecord(rec); App.commitState({ clearPreImport: true, immediate: true }); App.render();
          });
        }
        if (!rec.done && !Store.pendingCheck(rec)) {
          addAction('跳过', () => {
            rec.done = true; rec.counted = true; rec.skippedMedia = 'manual';
            rec.lastVisit = new Date().toISOString(); rec.outcome = '手动跳过';
            Store.touchRecord(rec); App.commitState({ clearPreImport: true, immediate: true }); App.render();
          });
        }
        if (['repeated-failure', 'unavailable', 'manual', 'mixed', 'stale-clean'].includes(rec.skippedMedia)) {
          addAction('重试', () => {
            rec.done = false; rec.resumeFailures = 0; rec.postFailure = false;
            rec.skippedMedia = ''; rec.lastError = ''; rec.outcome = '待重试';
            Store.touchRecord(rec); App.commitState({ clearPreImport: true, immediate: true }); App.render();
          });
        }
        if (Store.pendingCheck(rec)) {
          addAction('已核实', () => {
            rec.done = true; rec.outcome = '已手动核实';
            Store.touchRecord(rec); App.commitState({ clearPreImport: true, immediate: true }); App.render();
          });
        }
        tr.append(tdOutcome);
        frag.append(tr);
      }
      tbody.replaceChildren(frag);
    },

    mount(ctx) {
      if (App.host || !ctx) return;

      const loaded = Store.load(ctx.storageScope);
      App.ctx = ctx;
      App.state = loaded.state;
      App.origCache = Store.loadOrigCache(ctx.owner);
      App.layoutPrefs = LayoutManager.loadPrefs();
      LayoutManager.apply(App.layoutPrefs);

      App.batch = [];
      App.historyView = 'history';
      App.historySearch = '';
      App.historyPage = 0;
      App.message = loaded.recoveredFromBackup
        ? '检测到主存储异常，已自动从冗余备份完整恢复进度'
        : (Object.keys(App.state.records).length
          ? '已载入进度，确认目录后可继续'
          : '先选保存文件夹，再点「开始/继续」');

      const defaultOpen = ctx.kind === 'likes' || ctx.subMode === 'photo-grid';
      const host = document.createElement('div');
      host.id = 'x-likes-archive-panel';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          :host { position: fixed; right: 14px; bottom: 14px; z-index: 2147483640; width: min(600px, 95vw); font: 12.5px/1.45 system-ui, -apple-system, sans-serif; color: #161d26; }
          .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; box-shadow: 0 8px 28px rgba(15,23,42,.18); overflow: hidden; }
          summary { list-style: none; display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; cursor: pointer; font-weight: 600; user-select: none; }
          summary::-webkit-details-marker { display: none; }
          .body { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
          .badge { font-size: 11px; padding: 1px 7px; border-radius: 99px; background: #e2e8f0; color: #334155; font-weight: 500; margin-left: auto; white-space: nowrap; }
          .badge[data-state="run"] { background: #dcfce7; color: #166534; }
          .muted { color: #64748b; font-size: 12px; }
          .row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
          button, input, select { font: inherit; border: 1px solid #cbd5e1; border-radius: 6px; padding: 4px 8px; background: #fff; color: inherit; }
          button { cursor: pointer; white-space: nowrap; }
          button:hover:not(:disabled) { background: #f1f5f9; }
          button:disabled { opacity: .45; cursor: not-allowed; }
          button.primary { background: #0f172a; color: #fff; border-color: #0f172a; }
          button.primary:hover:not(:disabled) { background: #1e293b; }
          button.warn { color: #b91c1c; border-color: #fecaca; }
          input[type=number] { width: 56px; padding: 3px 6px; }
          input[type=search], input[type=url] { flex: 1 1 100px; min-width: 90px; padding: 4px 8px; }
          #pageInfo { white-space: nowrap; font-size: 11.5px; }
          #prevPage, #nextPage { padding: 3px 7px; }
          #status { padding: 5px 8px; border-radius: 6px; background: #fffbeb; color: #92400e; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
          #recentUnlikeBar { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 6px; background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; font-size: 12px; flex-wrap: wrap; }
          #recentUnlikeBar[hidden] { display: none; }
          #modeHint { padding: 5px 8px; border-radius: 6px; background: #eff6ff; color: #1e40af; font-size: 12px; }
          details.more { border: 1px solid #e2e8f0; border-radius: 6px; padding: 5px 8px; background: #f8fafc; }
          details.more > summary { padding: 2px 0; background: none; border: 0; font-weight: 500; font-size: 12px; color: #475569; }
          details.more .grp { margin-top: 7px; padding-top: 6px; border-top: 1px dashed #e2e8f0; display: flex; flex-direction: column; gap: 5px; }
          details.more .grp:first-of-type { margin-top: 5px; padding-top: 4px; border-top: 0; }
          .table-wrap { max-height: 220px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 6px; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; table-layout: fixed; }
          th, td { padding: 5px 7px; text-align: left; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
          th { position: sticky; top: 0; background: #f8fafc; font-weight: 600; color: #475569; white-space: nowrap; z-index: 1; }
          th.col-post, td.col-post { width: 118px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          th.col-files, td.col-files { width: 74px; white-space: nowrap; }
          th.col-follow, td.col-follow { width: 58px; white-space: nowrap; }
          td.col-outcome { word-break: break-word; }
          a { color: #1d4ed8; text-decoration: none; }
          a:hover { text-decoration: underline; }
          .mini-link { font-size: 11px; color: #0369a1; white-space: nowrap; }
          .mini-btn { font-size: 11px; padding: 1px 6px; white-space: nowrap; }
          label.chk { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; }
        </style>
        <details class="card" ${defaultOpen ? 'open' : ''}>
          <summary>
            <span id="panelTitle">X 原图归档</span>
            <span id="ownerTag" class="muted"></span>
            <span id="badge" class="badge" data-state="idle">就绪</span>
          </summary>
          <div class="body">
            <div id="stats" class="muted"></div>
            <div id="modeHint" hidden></div>
            <div class="row">
              <button data-run id="dirBtn">选择目录</button>
              <button data-run id="testBtn" title="仅试下当前屏一张原图，不改批次进度、不取消点赞">单张测试</button>
              <button data-run id="processBtn" class="primary">开始/继续</button>
              <button id="pauseBtn" class="warn" disabled>暂停</button>
              <label class="muted" style="margin-left:auto" title="每贴处理间隔秒数（最低1秒）">间隔 <input id="gap" type="number" min="1" step="0.5" value="${CONFIG.GAP_DEFAULT_SEC}">s</label>
            </div>
            <div class="row" data-likes-only>
              <label class="chk" title="纯图全部存盘后，仅对明确已关注作者自动取消点赞；取消勾选则只下载不取赞">
                <input id="autoUnlike" type="checkbox" ${App.state.prefs.autoUnlike ? 'checked' : ''}>存图后自动取消“已关注”作者点赞（混合贴始终保留赞）
              </label>
            </div>
            <div id="status"></div>
            <div id="recentUnlikeBar" hidden>
              <span id="ruTag">刚取赞：</span>
              <a id="ruPostLink" target="_blank" rel="noopener noreferrer"></a>
              <a id="ruImgLink" class="mini-link" target="_blank" rel="noopener noreferrer" hidden>原图</a>
              <span id="ruCount" class="muted" style="margin-left:auto"></span>
              <button id="ruViewBtn" class="mini-btn" type="button">看全部</button>
              <button id="ruCloseBtn" class="mini-btn" type="button" title="收起提示（随时可在视图选“已取赞”找回）">×</button>
            </div>
            <details class="more">
              <summary>更多工具与选项</summary>
              <div class="grp">
                <div class="row">
                  <label class="chk" title="全站生效：把默认缩放下的 X 瀑布流宽度从 900px 拓宽到指定物理像素">
                    <input id="wfEnable" type="checkbox" ${App.layoutPrefs.enabled ? 'checked' : ''}>加宽瀑布流
                  </label>
                  <input id="wfWidth" type="number" min="${CONFIG.WATERFALL_MIN_PX}" max="${CONFIG.WATERFALL_MAX_PX}" step="50" value="${App.layoutPrefs.targetPx}">
                  <span class="muted">px <span id="wfHint"></span></span>
                  <label class="muted" style="margin-left:auto" title="每批最多处理的贴文数（10~500）">每批 <input id="batchLimit" type="number" min="${CONFIG.BATCH_LIMIT_MIN}" max="${CONFIG.BATCH_LIMIT_MAX}" step="10" value="${App.state.prefs.batchLimit || CONFIG.BATCH_LIMIT}">贴</label>
                </div>
              </div>
              <div class="grp">
                <div class="row">
                  <button data-run id="upgradeBtn" title="直连图片CDN将目录里已有的低清图替换为最高清原图，不触发X限流，不影响手动删掉的文件">升级目录低清图</button>
                  <label class="chk" title="同时从历史记录补下目录中不存在的图片（含已取赞贴；运行前会弹窗确认）"><input id="includeMissingUpgrade" type="checkbox" ${App.state.prefs.includeMissingUpgrade ? 'checked' : ''}>含历史记录缺失图</label>
                </div>
                <div class="row">
                  <button data-run id="pendingBtn" title="直接补下历史积压且已拿到图片地址的「待处理」贴文（不盲目取赞）">补下待处理</button>
                  <button data-run id="cleanPendingBtn" title="清理无图或无图片快照的旧僵尸「待处理」记录">清理无效待处理</button>
                  <button data-run id="rewindBtn" title="回到页首重新扫描并开启新一批">从页首补查</button>
                </div>
                <div class="row" data-likes-only>
                  <button data-run id="recheckFollowBtn" title="重新检查之前已存图的贴文，若作者现已关注则安全取消点赞">复检关注并取赞</button>
                  <button data-run id="requeueMixedBtn" title="把旧版跳过的图文混合贴重新加入待处理队列">补下旧混合贴</button>
                </div>
              </div>
              <div class="grp">
                <div class="row">
                  <label class="chk"><input id="includeQuoted" type="checkbox" ${App.state.prefs.includeQuoted ? 'checked' : ''}>含引用帖图</label>
                  <label class="chk" data-likes-only title="在喜欢列表手动点红心取消点赞时弹窗确认，防止帖子瞬间消失找不到；不影响脚本自动取赞"><input id="confirmManualUnlike" type="checkbox" ${App.state.prefs.confirmManualUnlike ? 'checked' : ''}>手动取赞二次确认</label>
                  <label class="chk" data-profile-only title="勾选后同时下载该主页转推的他人的图片"><input id="includeReposts" type="checkbox" ${App.state.prefs.includeReposts ? 'checked' : ''}>含转推贴</label>
                  <label class="chk"><input id="browserMode" type="checkbox">浏览器兼容下载</label>
                </div>
                <div class="row">
                  <input id="imageLink" type="url" placeholder="手动原图链接覆盖（可选，仅匹配同媒体ID）">
                </div>
              </div>
              <div class="grp">
                <div class="row">
                  <button id="jsonBtn">导出备份(JSON)</button>
                  <button data-run id="importBtn">导入备份(JSON)</button>
                  <button data-run id="undoImportBtn" class="warn" hidden>撤销上次导入</button>
                  <button id="csvBtn">导出表格(CSV)</button>
                  <button id="offlineBtn" data-likes-only title="仅用于显示X官方导出总数做进度参考，不会自动下载">导入 likes.js</button>
                  <button data-run id="cleanupStorageBtn" title="清理纯路过未下载的空白主页缓存，并压缩已完成记录冗余快照，显著降低CPU占用">存储瘦身</button>
                </div>
                <div id="dbMeta" class="muted"></div>
              </div>
            </details>
            <div class="row">
              <input id="historySearch" type="search" placeholder="搜索 @用户名 / 贴文ID / 链接">
              <select id="historyView">
                <option value="history">已操作</option>
                <option value="batch">本批</option>
                <option value="pending">待处理</option>
                <option value="unliked">已取赞</option>
                <option value="verify">待核实</option>
                <option value="issues">缺图/异常</option>
                <option value="all">全部</option>
              </select>
              <button id="prevPage">‹</button>
              <span id="pageInfo" class="muted"></span>
              <button id="nextPage">›</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th class="col-post">贴文</th><th class="col-files">图</th><th class="col-follow">关注</th><th>状态</th></tr></thead>
                <tbody></tbody>
              </table>
            </div>
          </div>
        </details>
      `;

      document.body.append(host);
      App.host = host;
      App.root = root;

      const card = root.querySelector('details.card');
      card.addEventListener('toggle', () => {
        if (card.open) App.render();
      });

      const updateWaterfall = () => {
        App.layoutPrefs = {
          enabled: root.querySelector('#wfEnable').checked,
          targetPx: Math.max(
            CONFIG.WATERFALL_MIN_PX,
            Math.min(CONFIG.WATERFALL_MAX_PX, Math.round(Number(root.querySelector('#wfWidth').value) || CONFIG.DEFAULT_WATERFALL_PHYSICAL_PX))
          ),
        };
        LayoutManager.savePrefs(App.layoutPrefs);
        LayoutManager.apply(App.layoutPrefs);
        App.render();
      };
      root.querySelector('#wfEnable').onchange = updateWaterfall;
      root.querySelector('#wfWidth').onchange = updateWaterfall;

      root.querySelector('#batchLimit').onchange = () => {
        const val = App.batchLimit();
        root.querySelector('#batchLimit').value = String(val);
        App.state.prefs.batchLimit = val;
        App.commitState();
        App.render();
      };

      root.querySelector('#dirBtn').onclick = () => App.chooseDirectory().catch(e => App.setStatus(e.message));
      root.querySelector('#testBtn').onclick = () => App.testSingle();
      root.querySelector('#processBtn').onclick = () => App.executeBatch();
      root.querySelector('#rewindBtn').onclick = () => App.executeBatch({ rewind: true });
      root.querySelector('#pendingBtn').onclick = () => App.executeBatch({ pendingOnly: true });
      root.querySelector('#cleanPendingBtn').onclick = () => App.cleanStalePending();
      root.querySelector('#cleanupStorageBtn').onclick = () => App.cleanupStorage();
      root.querySelector('#upgradeBtn').onclick = () => App.upgradeLowResInDirectory();
      root.querySelector('#recheckFollowBtn').onclick = () => App.recheckFollowAndUnlike();
      root.querySelector('#requeueMixedBtn').onclick = () => App.requeueSkippedMixed();
      root.querySelector('#pauseBtn').onclick = () => App.requestPause();

      root.querySelector('#autoUnlike').onchange = e => {
        App.state.prefs.autoUnlike = e.target.checked;
        App.commitState();
      };
      root.querySelector('#confirmManualUnlike').onchange = e => {
        App.state.prefs.confirmManualUnlike = e.target.checked;
        App.commitState();
      };
      root.querySelector('#ruViewBtn').onclick = () => {
        App.historyView = 'unliked';
        App.historyPage = 0;
        root.querySelector('#historyView').value = 'unliked';
        App.render();
      };
      root.querySelector('#ruCloseBtn').onclick = () => {
        App._unlikeBarDismissed = true;
        App.render();
      };
      root.querySelector('#includeQuoted').onchange = e => {
        App.state.prefs.includeQuoted = e.target.checked;
        App.commitState();
        App.render();
      };
      root.querySelector('#includeReposts').onchange = e => {
        App.state.prefs.includeReposts = e.target.checked;
        App.commitState();
      };
      root.querySelector('#includeMissingUpgrade').onchange = e => {
        App.state.prefs.includeMissingUpgrade = e.target.checked;
        App.commitState();
      };

      root.querySelector('#csvBtn').onclick = () => Store.exportFile(App.ctx, App.state, 'csv');
      root.querySelector('#jsonBtn').onclick = () => Store.exportFile(App.ctx, App.state, 'json');
      root.querySelector('#historyView').onchange = e => { App.historyView = e.target.value; App.historyPage = 0; App.render(); };
      root.querySelector('#historySearch').oninput = e => {
        App.historySearch = e.target.value;
        App.historyPage = 0;
        clearTimeout(App._searchTimer);
        App._searchTimer = setTimeout(() => App.render(), 150);
      };
      root.querySelector('#prevPage').onclick = () => { App.historyPage--; App.render(); };
      root.querySelector('#nextPage').onclick = () => { App.historyPage++; App.render(); };

      root.querySelector('#undoImportBtn').onclick = () => {
        const info = Store.getPreImportInfo(App.ctx.storageScope);
        if (!info) { App.setStatus('没有可撤销的导入快照'); return; }
        const ok = window.confirm(
          `确定要撤销上次导入吗？\n\n将把当前 ${Object.keys(App.state.records).length} 条记录恢复到导入前的 ${info.count} 条（快照时间：${info.savedAt || '未知'}）。`
        );
        if (!ok) return;
        try {
          App.state = Store.rollbackLastImport(App.ctx.storageScope);
          App.message = '已撤销上次导入并恢复到导入前状态';
          App.render();
        } catch (e) {
          App.setStatus(e.message);
        }
      };

      root.querySelector('#offlineBtn').onclick = () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.js,.json';
        input.onchange = async () => {
          try {
            const file = input.files[0];
            if (!file) return;
            App.state.archive = {
              name: file.name,
              count: Store.parseLikesArchiveCount(await file.text()),
              at: new Date().toISOString(),
            };
            App.commitState({ immediate: true });
            App.message = `已载入参考总数 ${file.name}：${App.state.archive.count} 条`;
            App.render();
          } catch (e) {
            App.setStatus(e.message);
          }
        };
        input.click();
      };

      root.querySelector('#importBtn').onclick = () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.onchange = async () => {
          try {
            const file = input.files[0];
            if (!file) return;
            const { nextState, added, merged } = Store.mergeImportedProgress(App.ctx, await file.text());
            App.state = nextState;
            App.commitState({ immediate: true, syncBackup: true });
            App.message = `导入成功：新增 ${added} 条，合并 ${merged} 条（新任务开始前可点“撤销上次导入”）`;
            App.render();
          } catch (e) {
            App.setStatus(e.message);
          }
        };
        input.click();
      };

      App._unlikeBarDismissed = false;
      App._bindUnlikeGuard();
      App.initSavedDirectory(ctx.owner);
      // 不在挂载时被动扫描写盘，避免日常逛主页产生空白垃圾库与大量“待处理”记录
      App.render();
    },

    _bindUnlikeGuard() {
      App._unbindUnlikeGuard();
      if (App.ctx?.kind !== 'likes') return;
      const handler = e => {
        if (PageActions._scriptClickingUnlike || !App.state || App.ctx?.kind !== 'likes') return;
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        const btn = target.closest('[data-testid="unlike"], button[aria-pressed="true"]');
        if (!btn) return;
        const article = btn.closest('article');
        if (!article || article.parentElement?.closest('article')) return;
        const likeInfo = Scanner.findLikeButton(article);
        if (!likeInfo.button || likeInfo.button !== btn || !likeInfo.liked) return;

        const post = Scanner.extractTweet(article);
        if (!post) return;

        if (App.confirmManualUnlike()) {
          const ok = window.confirm(
            `确定要取消点赞 @${post.author} 的贴文吗？\n取消后该贴可能会瞬间从喜欢列表消失。\n\n${post.url}`
          );
          if (!ok) {
            e.preventDefault();
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            return;
          }
        }

        // 在 X 把帖子瞬间移除列表之前留痕，确保随时可点开原帖找回重赞
        const firstImg = post.images?.[0]?.url || post.quotedImages?.[0]?.url || '';
        const nowIso = new Date().toISOString();
        Store.recordUnliked(App.state, {
          id: post.id,
          author: post.author,
          authorName: post.authorName || '',
          url: post.url,
          imageLink: firstImg,
          at: nowIso,
          source: 'manual',
        });
        const existing = App.state.records[post.id];
        if (existing) {
          existing.unlikedAt = nowIso;
          if (!/取消点赞/.test(existing.outcome || '')) {
            existing.outcome = existing.done ? `${existing.outcome} · 手动取赞` : '手动取赞（已留痕）';
          }
          if (!existing.imageLink && firstImg) existing.imageLink = firstImg;
          Store.touchRecord(existing);
        } else {
          App.state.records[post.id] = {
            id: post.id,
            author: post.author,
            authorName: post.authorName || '',
            url: post.url,
            firstSeen: nowIso,
            unlikedAt: nowIso,
            imageLink: firstImg,
            files: [],
            done: false,
            counted: false,
            outcome: '手动取赞（已留痕）',
          };
          Store.rememberPost(App.state.records[post.id], post);
        }
        App._unlikeBarDismissed = false;
        App.commitState();
        App.scheduleRender();
      };
      document.addEventListener('click', handler, true);
      App._unlikeClickHandler = handler;
    },

    _unbindUnlikeGuard() {
      if (App._unlikeClickHandler) {
        document.removeEventListener('click', App._unlikeClickHandler, true);
        App._unlikeClickHandler = null;
      }
    },

    unmount() {
      if (!App.host) return;
      App._unbindUnlikeGuard();
      App.restoreTabTitle();
      Store.flushCommit();
      if (App._renderRaf) { cancelAnimationFrame(App._renderRaf); App._renderRaf = 0; }
      if (App._renderTimer) { clearTimeout(App._renderTimer); App._renderTimer = null; }
      if (App._searchTimer) { clearTimeout(App._searchTimer); App._searchTimer = null; }
      App.host.remove();
      App.host = null;
      App.root = null;
      App.ctx = null;
    },
  };

  // =========================================================================
  // 12. 全站瀑布流样式首帧注入与低开销 SPA 路由监听
  // =========================================================================
  // 在 document-start 立刻应用瀑布流宽度样式，避免页面先按 600px 绘制后再跳宽造成视觉闪烁 (CLS)
  LayoutManager.apply();

  let appBootstrapped = false;
  let lastCheckedHref = '';
  let lastMissHref = '';
  let lastMissCount = 0;

  const isSupportedCandidatePath = pathname => {
    const clean = String(pathname || '').replace(/\/+$/, '');
    if (/^\/i\/history\/likes$/i.test(clean)) return true;
    const parts = clean.split('/').filter(Boolean);
    if (parts.length < 1 || parts.length > 2) return false;
    const first = parts[0].toLowerCase();
    if (!/^[a-z0-9_]{1,15}$/i.test(first) || CONFIG.RESERVED_PATHS.has(first)) return false;
    if (parts.length === 1) return true;
    const second = parts[1].toLowerCase();
    return second === 'media' || second === 'likes';
  };

  const syncRoute = ({ force = false } = {}) => {
    const href = location.href;
    if (!force && href === lastCheckedHref) {
      if (App.host) return;
      if (!isSupportedCandidatePath(location.pathname)) return;
      if (lastMissHref === href && lastMissCount >= 3) return;
    }
    lastCheckedHref = href;
    const nextCtx = PageContext.detect();
    if (!nextCtx) {
      lastMissCount = lastMissHref === href ? lastMissCount + 1 : 1;
      lastMissHref = href;
    } else {
      lastMissHref = '';
      lastMissCount = 0;
    }
    if (App.host) {
      if (!App.running && (!nextCtx || nextCtx.routeKey !== App.ctx?.routeKey)) {
        App.unmount();
      }
    }
    if (!App.host && nextCtx) {
      App.mount(nextCtx);
    }
  };

  const bootstrapApp = () => {
    if (appBootstrapped) return;
    appBootstrapped = true;
    LayoutManager.apply();

    document.addEventListener('visibilitychange', () => {
      if (!App.root) return;
      if (document.hidden) App.renderStatus();
      else App.render();
    });
    window.addEventListener('pagehide', () => {
      if (App.state && App.ctx) {
        if (App.running) App.updateRunProgress('running');
        Store.commit(App.ctx.storageScope, App.state, { syncBackup: true });
      } else {
        Store.flushCommit();
      }
    });

    // 监听 SPA 路由切换，并用极低频兜底替代高频 DOM 轮询
    try {
      const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      for (const method of ['pushState', 'replaceState']) {
        const orig = pageWin.history?.[method];
        if (typeof orig === 'function') {
          pageWin.history[method] = function (...args) {
            const ret = orig.apply(this, args);
            setTimeout(() => syncRoute({ force: true }), 120);
            return ret;
          };
        }
      }
    } catch {}
    window.addEventListener('popstate', () => setTimeout(() => syncRoute({ force: true }), 120));
    setInterval(() => syncRoute(), 6000);

    syncRoute({ force: true });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapApp, { once: true });
  } else {
    bootstrapApp();
  }
})();
