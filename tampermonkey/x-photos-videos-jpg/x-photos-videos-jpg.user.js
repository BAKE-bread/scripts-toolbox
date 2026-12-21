// ==UserScript==
// @name         X 照片 / 视频独立标签 + JPG 图片
// @name:en      X Split Photos & Videos Tabs + True JPEG
// @namespace    https://github.com/BAKE-bread/scripts-toolbox
// @version      2.1.0
// @description  将 X（Twitter）个人主页的「媒体」拆分为独立的「照片」与「视频」标签，免整页刷新静默切换并保留返回滚动位置；同时将帖文图片的 src/srcset 转为真正的 JPEG（含失败自动回退）。
// @description:en Split X (Twitter) profile Media tab into standalone Photos and Videos tabs with silent SPA switching and scroll restoration, while rewriting post image src/srcset to true JPEG with automatic fallback.
// @author       BAKE-bread
// @license      MIT
// @homepageURL  https://github.com/BAKE-bread/scripts-toolbox/tree/main/tampermonkey/x-photos-videos-jpg
// @supportURL   https://github.com/BAKE-bread/scripts-toolbox/issues
// @updateURL    https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-photos-videos-jpg/x-photos-videos-jpg.user.js
// @downloadURL  https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-photos-videos-jpg/x-photos-videos-jpg.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  const GUARD_KEY = '__xPhotosVideosJpgV2__';
  if (window[GUARD_KEY]) return;
  window[GUARD_KEY] = true;

  // =========================================================================
  // 1. 配置（兼容 @grant none 与可选 localStorage / GM_getValue）
  // =========================================================================
  const DEFAULT_CONFIG = {
    // 直接访问 /<用户名>/media（无 ?filter=）时的默认视图：'photos' | 'videos'
    defaultMediaType: 'photos',
    // 是否将帖文静态照片（pbs.twimg.com/media/）改写为真正的 JPEG
    forceJpg: true,
    // 是否输出调试日志
    debug: false,
  };

  function readConfig() {
    const cfg = { ...DEFAULT_CONFIG };
    try {
      const raw = window.localStorage?.getItem('xpv-config-v2');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (parsed.defaultMediaType === 'photos' || parsed.defaultMediaType === 'videos') {
            cfg.defaultMediaType = parsed.defaultMediaType;
          }
          if (typeof parsed.forceJpg === 'boolean') cfg.forceJpg = parsed.forceJpg;
          if (typeof parsed.debug === 'boolean') cfg.debug = parsed.debug;
        }
      }
    } catch {
      // 忽略隐私模式或受限存储异常
    }
    try {
      if (typeof GM_getValue === 'function') {
        const mt = GM_getValue('defaultMediaType', null);
        if (mt === 'photos' || mt === 'videos') cfg.defaultMediaType = mt;
        const fj = GM_getValue('forceJpg', null);
        if (typeof fj === 'boolean') cfg.forceJpg = fj;
        const db = GM_getValue('debug', null);
        if (typeof db === 'boolean') cfg.debug = db;
      }
    } catch {
      // @grant none 环境下不使用 GM_getValue
    }
    return cfg;
  }

  const config = readConfig();

  function log(...args) {
    if (config.debug) {
      console.log('[x-photos-videos-jpg]', ...args);
    }
  }

  // =========================================================================
  // 2. 多语言词典与样式注入
  // =========================================================================
  const STYLE_ID = 'xpv-media-button-fix-style';

  const I18N_PHOTOS = [
    'photos', 'photo', '照片', '相片', '写真', '画像', '사진', 'fotos', 'bilder',
    'immagini', 'afbeeldingen', 'zdjęcia', 'fotoğraflar',
  ];
  const I18N_VIDEOS = [
    'videos', 'video', '视频', '影片', '視訊', '動画', '동영상', 'vídeos',
    'vidéos', 'vidéo', 'wideo', 'videolar',
  ];
  const I18N_MEDIA = [
    'media', '媒体', '媒體', 'メディア', '미디어', 'médias', 'medien', 'multimedia',
  ];

  function getLocalizedLabels() {
    const lang = (document.documentElement?.lang || navigator.language || 'en').toLowerCase();
    if (/^zh-(tw|hk|mo|hant)/.test(lang)) return { photos: '相片', videos: '影片' };
    if (lang.startsWith('zh')) return { photos: '照片', videos: '视频' };
    if (lang.startsWith('ja')) return { photos: '写真', videos: '動画' };
    if (lang.startsWith('ko')) return { photos: '사진', videos: '동영상' };
    if (lang.startsWith('fr')) return { photos: 'Photos', videos: 'Vidéos' };
    if (lang.startsWith('es')) return { photos: 'Fotos', videos: 'Vídeos' };
    return { photos: 'Photos', videos: 'Videos' };
  }

  function matchesKeyword(text, keywordList) {
    if (!text) return false;
    const clean = text.trim().toLowerCase();
    return keywordList.some(kw => clean.includes(kw));
  }

  function installStyle() {
    const mount = document.head || document.documentElement;
    if (!mount || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* 静默切换下拉菜单时隐藏旧版 #layers 与新版 Base UI 浮层，防止视觉闪烁 */
      .x-media-menu-silent-hide,
      html.x-media-menu-silent-hide #layers,
      html.x-media-menu-silent-hide [role="menu"],
      html.x-media-menu-silent-hide [data-slot="xds-menu-content"],
      html.x-media-menu-silent-hide [data-base-ui-portal] {
        opacity: 0 !important;
        pointer-events: none !important;
        visibility: hidden !important;
      }
      /* 隐藏 Photos 与 Videos 选项卡内部的下拉箭头及占位容器，消除未激活态 12px 水平平移与居中偏移 */
      [role="tablist"] :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]) :is(svg, span.shrink-0:has(svg), span[class*="size-4"]:has(svg)) {
        display: none !important;
      }
      [role="tablist"] :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]) .pe-2 {
        padding-inline-end: 0 !important;
      }
      [role="tablist"] :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]) .gap-2 {
        gap: 0 !important;
      }
      [role="tablist"] :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]) span {
        translate: none !important;
        transform: none !important;
        transition-property: color, opacity !important;
      }
      [data-x-role="photos-tab"],
      [data-x-role="videos-tab"] {
        cursor: pointer !important;
        user-select: none !important;
      }
      [data-x-role="photos-tab"]:hover,
      [data-x-role="videos-tab"]:hover {
        background-color: rgba(127, 127, 127, 0.08);
      }
      /* 选项卡激活与未激活状态（兼容明/暗色及新版 CSS 变量） */
      :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]) [data-tab-underline]:not(.x-tab-indicator-hide) {
        visibility: visible !important;
      }
      :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]):is([aria-selected="true"], :has([aria-selected="true"])) span {
        font-weight: 700 !important;
        color: var(--x-fg-primary, rgb(231, 233, 234)) !important;
      }
      :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]):is([aria-selected="false"], :has([aria-selected="false"])) span {
        font-weight: 500 !important;
        color: var(--x-fg-secondary, rgb(113, 118, 123)) !important;
      }
      @media (prefers-color-scheme: light) {
        html:not([style*="color-scheme: dark"]) :is([data-x-role="photos-tab"], [data-x-role="videos-tab"]):is([aria-selected="true"], :has([aria-selected="true"])) span {
          color: var(--x-fg-primary, rgb(15, 20, 25)) !important;
        }
      }
      .x-tab-indicator-hide {
        display: none !important;
      }
    `;
    mount.appendChild(style);
  }

  function setSilentMenuHide(hidden) {
    const layers = document.getElementById('layers');
    if (document.documentElement) {
      document.documentElement.classList.toggle('x-media-menu-silent-hide', hidden);
    }
    if (layers) {
      layers.classList.toggle('x-media-menu-silent-hide', hidden);
    }
  }

  // =========================================================================
  // 3. 帖文静态图片真正 JPEG 改写（src / srcset / <source> + 失败自动回退）
  // =========================================================================
  const imageRecords = new WeakMap();
  const rejectedUrls = new Set();
  const MAX_REJECTED_CACHE = 5000;

  function addRejectedUrl(url) {
    if (!url) return;
    if (rejectedUrls.size >= MAX_REJECTED_CACHE) {
      const first = rejectedUrls.values().next().value;
      if (first !== undefined) rejectedUrls.delete(first);
    }
    rejectedUrls.add(url);
  }

  // 仅改写帖文静态照片（/media/...）；跳过 GIF、头像、视频封面与卡片图
  function toJpegUrl(value) {
    if (!value || typeof value !== 'string') return value;
    // 高速预筛：绝大多数头像/图标/数据 URI 直接跳过，避免构造大量 URL 对象消耗 CPU
    if (!value.includes('pbs.twimg.com/media/')) return value;
    if (value.includes('format=jpg') && !/\.(?:webp|png|avif)(?=:|$|\?)/i.test(value)) {
      return value;
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      return value;
    }
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'pbs.twimg.com' ||
      !/^\/media\/[a-z0-9_-]+(?:\.(?:jpe?g|webp|png|avif))?(?::[a-z0-9_]+)?$/i.test(url.pathname)
    ) {
      return value;
    }
    if ((url.searchParams.get('format') || '').toLowerCase() === 'gif') {
      return value;
    }
    if (/\.(?:webp|png|avif)(?=:|$)/i.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\.(?:webp|png|avif)(?=:|$)/i, '.jpg');
    }
    url.searchParams.set('format', 'jpg');
    const target = url.href;
    return rejectedUrls.has(target) ? value : target;
  }

  function toJpegSrcset(value) {
    // pbs.twimg.com/media/ 地址不含逗号；保留各候选的宽度/密度描述符
    return value
      .split(',')
      .map(part => part.replace(/^(\s*)(\S+)/, (_all, space, url) => space + toJpegUrl(url)))
      .join(',');
  }

  function rewriteAttr(el, attr, transform) {
    const before = el.getAttribute(attr);
    if (!before) return false;
    const after = transform(before);
    if (after === before) return false;
    let records = imageRecords.get(el);
    if (!records) {
      records = new Map();
      imageRecords.set(el, records);
    }
    records.set(attr, { before, after });
    el.setAttribute(attr, after);
    return true;
  }

  function fixImageElement(el) {
    if (!config.forceJpg || !el || el.nodeType !== 1) return;
    const tag = el.tagName;
    if (tag !== 'IMG' && tag !== 'SOURCE') return;
    const changedSet = rewriteAttr(el, 'srcset', toJpegSrcset);
    rewriteAttr(el, 'src', toJpegUrl);
    if (tag === 'SOURCE' && changedSet && /image\/(webp|png|avif)/i.test(el.getAttribute('type') || '')) {
      rewriteAttr(el, 'type', () => 'image/jpeg');
    }
  }

  function scanImages(root) {
    if (!config.forceJpg || !root) return;
    if (root.nodeType === 1) {
      const tag = root.tagName;
      if (tag === 'IMG' || tag === 'SOURCE') {
        fixImageElement(root);
        return;
      }
      // 叶子文本/图标节点不含子元素，直接跳过 querySelectorAll 大幅降低滚动 CPU 开销
      if (root.childElementCount === 0) return;
    }
    if (typeof root.querySelectorAll === 'function') {
      root.querySelectorAll('img,source').forEach(fixImageElement);
    }
  }

  function restoreFailedImage(target) {
    if (!config.forceJpg) return;
    if (!target || target.tagName !== 'IMG') return;
    const picture = typeof target.closest === 'function' ? target.closest('picture') : null;
    const group = picture ? Array.from(picture.querySelectorAll('img,source')) : [target];
    for (const el of group) {
      const records = imageRecords.get(el);
      if (!records) continue;
      for (const [attr, record] of records) {
        // React 已复用该 DOM 节点显示其他图片时，不误还原旧地址
        if (el.getAttribute(attr) !== record.after) continue;
        if (attr === 'src') {
          addRejectedUrl(record.after);
        } else if (attr === 'srcset') {
          for (const item of record.after.split(',')) {
            addRejectedUrl(item.trim().split(/\s+/)[0]);
          }
        }
        el.setAttribute(attr, record.before);
      }
      imageRecords.delete(el);
    }
  }

  document.addEventListener('error', e => restoreFailedImage(e.target), true);
  // 不拦截右键菜单；确保原生「图片另存为」保存的是真正的 JPEG
  document.addEventListener('contextmenu', e => {
    if (e.target && e.target.tagName === 'IMG') fixImageElement(e.target);
  }, true);

  // =========================================================================
  // 4. 个人主页路径解析与原生媒体标签识别
  // =========================================================================
  let isExecutingSwitch = false;
  let isForwardingVideoNavigation = false;
  let pendingTargetMode = null; // 'photos' | 'videos' | null
  let currentActiveMode = 'photos'; // 'photos' | 'videos'
  let lastHandledPath = '';
  let mountedState = null; // { tablist, photosWrapper, nativeLink, videosWrapper, username, isMedia }

  const NON_PROFILE_ROOTS = new Set([
    'home', 'explore', 'notifications', 'messages', 'settings', 'i', 'compose',
    'search', 'lists', 'bookmarks', 'premium', 'communities', 'jobs', 'tos',
    'privacy', 'account', 'logout', 'login', 'signup', 'x', 'about', 'intent',
    'hashtag', 'grok', 'download', 'articles', 'chat', 'calls', 'money', 'history',
  ]);

  const PROFILE_SECTIONS = new Set([
    'media', 'with_replies', 'reposts', 'highlights', 'articles', 'likes',
    'affiliates', 'subscriptions', 'subs', 'verified_followers', 'followers',
    'following', 'all',
  ]);

  function getProfilePathInfo(pathname = window.location.pathname) {
    const parts = String(pathname || '').split('/').filter(Boolean);
    if (parts.length === 0 || parts.length > 2) return null;

    const first = parts[0].toLowerCase();
    if (!/^[a-z0-9_]{1,15}$/i.test(first) || NON_PROFILE_ROOTS.has(first)) return null;

    if (parts.length === 1) {
      return { username: parts[0], subPath: '', isMedia: false };
    }

    const second = parts[1].toLowerCase();
    if (second === 'status' || !PROFILE_SECTIONS.has(second)) return null;

    return {
      username: parts[0],
      subPath: parts[1],
      isMedia: second === 'media',
    };
  }

  function isTweetDetailPath(pathname = window.location.pathname) {
    const parts = String(pathname || '').split('/').filter(Boolean);
    return (
      (parts.length >= 3 && parts[1].toLowerCase() === 'status') ||
      (parts.length >= 4 && parts[0].toLowerCase() === 'i' && parts[1].toLowerCase() === 'web' && parts[2].toLowerCase() === 'status')
    );
  }

  function getMediaModeFromUrl(search = window.location.search) {
    const filter = new URLSearchParams(search).get('filter')?.toLowerCase();
    if (filter === 'photo' || filter === 'photos') return 'photos';
    if (filter === 'video' || filter === 'videos') return 'videos';
    return null;
  }

  function isProfileMediaLink(link, info) {
    if (!link || !info) return false;
    try {
      const linkPath = new URL(link.getAttribute('href'), window.location.origin)
        .pathname.replace(/\/+$/, '').toLowerCase();
      return linkPath === `/${info.username}/media`.toLowerCase();
    } catch {
      return false;
    }
  }

  function isMediaMenuLabel(el) {
    const nodes = [el, ...el.querySelectorAll('span')];
    return nodes.some(node => {
      const text = (node.textContent || '').trim().toLowerCase();
      return I18N_PHOTOS.includes(text) || I18N_VIDEOS.includes(text) || I18N_MEDIA.includes(text);
    });
  }

  const TAB_CONTROL = 'a[href], button[role="tab"]';
  const MENU_TAB = 'button[role="tab"][aria-haspopup="menu"]';
  const VIDEOS_TAB = '[data-x-role="videos-tab"]';
  const boundPhotosControls = new WeakSet();
  const videoTabSources = new WeakMap();

  function getNativeMediaControl(tablist, info) {
    if (!tablist || !info) return null;
    const tabs = Array.from(tablist.querySelectorAll(TAB_CONTROL)).filter(
      tab => tab.closest('[role="tablist"]') === tablist && !tab.closest(VIDEOS_TAB)
    );
    const mediaLink = tabs.find(tab => tab.matches('a[href]') && isProfileMediaLink(tab, info));
    if (mediaLink) return mediaLink;

    const profilePaths = ['', '/with_replies', '/reposts', '/articles', '/subs', '/highlights', '/all', '/likes'];
    const profileRoot = `/${info.username.toLowerCase()}`;
    const firstProfileLink = tabs.findIndex(tab =>
      tab.matches('a[href]') &&
      profilePaths.some(suffix => tab.pathname.replace(/\/+$/, '').toLowerCase() === profileRoot + suffix)
    );
    if (firstProfileLink === -1) return null;

    const mediaMenus = tabs.slice(firstProfileLink + 1).filter(tab => tab.matches(MENU_TAB));
    if (mediaMenus.length === 1) return mediaMenus[0];
    return mediaMenus.find(isMediaMenuLabel) || null;
  }

  function getProfileTablist(info = getProfilePathInfo()) {
    if (!info) return null;
    const tablists = Array.from(document.querySelectorAll('[role="tablist"]'));
    return tablists.find(tablist =>
      !tablist.closest(VIDEOS_TAB) && getNativeMediaControl(tablist, info)
    ) || null;
  }

  function isModifiedClick(e) {
    return Boolean(e && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (typeof e.button === 'number' && e.button !== 0)));
  }

  function singleClick(el) {
    if (!el) return;
    if (typeof el.click === 'function') {
      el.click();
      return;
    }
    el.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      view: window,
    }));
  }

  // =========================================================================
  // 5. 核心：免刷新静默切换「照片 / 视频」模式
  // =========================================================================
  function ensureMode(targetType, callback) {
    if (isExecutingSwitch) {
      if (callback) callback(false);
      return;
    }

    const info = getProfilePathInfo();
    if (!info || !info.isMedia) {
      if (callback) callback(false);
      return;
    }

    const tablist = getProfileTablist(info);
    const nativeTab = getNativeMediaControl(tablist, info);
    if (!nativeTab) {
      if (callback) callback(false);
      return;
    }

    isExecutingSwitch = true;
    log(`[ensureMode] Switching to: ${targetType}`);

    // 静默隐藏下拉浮层，避免弹出闪烁
    setSilentMenuHide(true);

    const menuSelector = '[role="menu"], [data-slot="xds-menu-content"], #layers [data-testid="Dropdown"], #layers [data-testid="sheetDialog"]';
    const existingMenus = new Set(document.querySelectorAll(menuSelector));

    // 单击原生标签打开下拉菜单
    singleClick(nativeTab);

    let attempts = 0;
    const maxAttempts = 25;

    const pollTimer = setInterval(() => {
      attempts++;

      const controlledId = nativeTab.getAttribute('aria-controls') || '';
      const controlledMenu = controlledId ? document.getElementById(controlledId) : null;
      const menu = controlledMenu?.matches('[role="menu"], [data-slot="xds-menu-content"]')
        ? controlledMenu
        : Array.from(document.querySelectorAll(menuSelector)).find(node => !existingMenus.has(node));

      const currentInfo = getProfilePathInfo();
      if (!currentInfo?.isMedia || currentInfo.username.toLowerCase() !== info.username.toLowerCase()) {
        attempts = maxAttempts;
      }

      const itemSelector = '[role="menuitem"], [role="menuitemradio"], [role="option"], div[role="button"]';
      const items = Array.from(menu?.querySelectorAll(itemSelector) || []).filter(
        el => !el.querySelector(itemSelector)
      );

      if (items.length && attempts < maxAttempts) {
        clearInterval(pollTimer);

        const isPhotos = targetType === 'photos';
        const targetWords = isPhotos ? I18N_PHOTOS : I18N_VIDEOS;
        const oppositeWords = isPhotos ? I18N_VIDEOS : I18N_PHOTOS;

        let targetItem = null;
        for (const item of items) {
          const text = (item.textContent || '').trim().toLowerCase();
          if (matchesKeyword(text, targetWords) && !matchesKeyword(text, oppositeWords)) {
            targetItem = item;
            break;
          }
        }

        const switchConfirmed = Boolean(targetItem);
        if (targetItem) {
          log(`[ensureMode] Clicking menu item: "${targetItem.textContent?.trim()}"`);
          singleClick(targetItem);
          currentActiveMode = targetType;
        } else {
          log(`[ensureMode] No matching menu item found for ${targetType}`);
        }

        setTimeout(() => {
          setSilentMenuHide(false);
          isExecutingSwitch = false;
          pendingTargetMode = null;
          setTabLabel(nativeTab, getLocalizedLabels().photos);
          updateTabVisuals();
          if (callback) callback(switchConfirmed);
        }, 80);
      } else if (attempts >= maxAttempts) {
        clearInterval(pollTimer);
        setSilentMenuHide(false);
        isExecutingSwitch = false;
        pendingTargetMode = null;
        log('[ensureMode] Dropdown menu did not appear; switch not confirmed');
        updateTabVisuals();
        if (callback) callback(false);
      }
    }, 40);
  }

  // =========================================================================
  // 6. 视觉同步与独立选项卡 DOM 管理
  // =========================================================================
  function updateTabVisuals() {
    const info = getProfilePathInfo();
    const tablist = getProfileTablist(info);
    if (!tablist) return;

    const photosWrapper = tablist.querySelector('[data-x-role="photos-tab"]');
    const videosWrapper = tablist.querySelector('[data-x-role="videos-tab"]');
    if (!photosWrapper || !videosWrapper) return;

    const photosLink = getNativeMediaControl(tablist, info);
    const videosLink = videosWrapper.matches(TAB_CONTROL)
      ? videosWrapper
      : videosWrapper.querySelector(TAB_CONTROL);

    function setIndicator(wrapper, isVisible) {
      const indicators = wrapper.querySelectorAll(
        '[data-tab-underline], div[style*="rgb(29, 155, 240)"], div[style*="rgb(239, 243, 244)"], div[style*="height: 4px"]'
      );
      indicators.forEach(ind => {
        ind.classList.toggle('x-tab-indicator-hide', !isVisible);
      });
    }

    if (info && info.isMedia) {
      const photosActive = currentActiveMode === 'photos';
      if (photosLink) photosLink.setAttribute('aria-selected', String(photosActive));
      if (videosLink) videosLink.setAttribute('aria-selected', String(!photosActive));
      setIndicator(photosWrapper, photosActive);
      setIndicator(videosWrapper, !photosActive);
    } else {
      if (photosLink) photosLink.setAttribute('aria-selected', 'false');
      if (videosLink) videosLink.setAttribute('aria-selected', 'false');
      setIndicator(photosWrapper, false);
      setIndicator(videosWrapper, false);
    }
  }

  function setTabLabel(control, label) {
    if (!control) return;
    const textNodes = Array.from(control.querySelectorAll('span')).flatMap(span =>
      Array.from(span.childNodes).filter(node => node.nodeType === 3 && node.nodeValue.trim())
    );
    const oldLabel = textNodes[0]?.nodeValue.trim();
    if (!oldLabel || oldLabel === label) return;
    // 新版按钮存在可见和占位两份 span 文本，统一替换
    for (const node of textNodes) {
      if (node.nodeValue.trim() === oldLabel) node.nodeValue = label;
    }
  }

  function bindTabKeyboardNavigation(control) {
    if (!control || control.dataset.xpvKeyNav) return;
    control.dataset.xpvKeyNav = '1';
    control.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const list = control.closest('[role="tablist"]');
      if (!list) return;
      const tabs = Array.from(list.querySelectorAll('[role="tab"]')).filter(
        tab => tab.offsetParent !== null
      );
      const index = tabs.indexOf(control);
      if (index === -1) return;
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? tabs.length - 1
            : (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      e.preventDefault();
      e.stopPropagation();
      tabs[next]?.focus();
    });
  }

  function isTabsAlreadyMounted(info) {
    if (
      !info ||
      !mountedState ||
      mountedState.username !== info.username ||
      mountedState.isMedia !== info.isMedia ||
      !mountedState.tablist?.isConnected ||
      !mountedState.photosWrapper?.isConnected ||
      !mountedState.nativeLink?.isConnected ||
      !mountedState.videosWrapper?.isConnected ||
      mountedState.photosWrapper.nextElementSibling !== mountedState.videosWrapper
    ) {
      return false;
    }
    const labels = getLocalizedLabels();
    return Boolean(mountedState.nativeLink.textContent?.includes(labels.photos));
  }

  function syncProfileTabs() {
    installStyle();
    const info = getProfilePathInfo();
    if (!info) {
      // 帖文弹层打开期间保留背后的个人页标签，避免回退时重建时间线
      return;
    }

    // O(1) 快速路径：当前主页的「照片 / 视频」标签已就位且未被 React 替换，免全页 querySelectorAll
    if (isTabsAlreadyMounted(info)) {
      return;
    }

    document.querySelectorAll('[role="tablist"][data-x-custom-tab="true"]').forEach(node => node.remove());
    const tablist = getProfileTablist(info);
    if (!tablist) return;

    const nativeLink = getNativeMediaControl(tablist, info);
    if (!nativeLink) return;

    const presentation = nativeLink.closest('[role="presentation"]');
    const nativeWrapper =
      presentation &&
      tablist.contains(presentation) &&
      presentation.querySelectorAll(TAB_CONTROL).length === 1
        ? presentation
        : nativeLink;

    const labels = getLocalizedLabels();

    nativeWrapper.setAttribute('data-x-role', 'photos-tab');
    setTabLabel(nativeLink, labels.photos);

    const next = nativeWrapper.nextElementSibling;
    let videosWrapper = next && videoTabSources.get(next) === nativeLink ? next : null;
    document.querySelectorAll('[data-x-custom-tab="true"][data-x-role="videos-tab"]').forEach(node => {
      if (node !== videosWrapper) node.remove();
    });

    if (!videosWrapper) {
      videosWrapper = nativeWrapper.cloneNode(true);
      videosWrapper.setAttribute('data-x-role', 'videos-tab');
      videosWrapper.setAttribute('data-x-custom-tab', 'true');
      videoTabSources.set(videosWrapper, nativeLink);
      videosWrapper.removeAttribute('id');
      videosWrapper.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));

      const videosLink = videosWrapper.matches(TAB_CONTROL)
        ? videosWrapper
        : videosWrapper.querySelector(TAB_CONTROL);

      if (videosLink) {
        for (const attr of ['aria-controls', 'aria-expanded', 'aria-haspopup', 'data-active', 'data-popup-open']) {
          videosLink.removeAttribute(attr);
        }
        if (videosLink.matches('a')) {
          videosLink.setAttribute('href', `/${info.username}/media?filter=video`);
        }
        setTabLabel(videosLink, labels.videos);
        bindTabKeyboardNavigation(videosLink);

        videosLink.addEventListener('click', e => {
          // 允许中键 / Ctrl+单击 / Shift+单击 等原生新标签页行为
          if (isModifiedClick(e)) return;
          e.preventDefault();
          e.stopPropagation();
          log('[Click] Videos tab clicked');

          const currentInfo = getProfilePathInfo();
          pendingTargetMode = 'videos';

          if (!currentInfo || !currentInfo.isMedia) {
            isForwardingVideoNavigation = true;
            try {
              nativeLink.click();
            } finally {
              isForwardingVideoNavigation = false;
            }
          } else {
            ensureMode('videos');
          }
        });
      }

      nativeWrapper.parentElement?.insertBefore(videosWrapper, nativeWrapper.nextSibling);
    } else {
      const videosLink = videosWrapper.matches(TAB_CONTROL)
        ? videosWrapper
        : videosWrapper.querySelector(TAB_CONTROL);
      if (videosLink) {
        setTabLabel(videosLink, labels.videos);
        if (videosLink.matches('a')) {
          const videoHref = `/${info.username}/media?filter=video`;
          if (videosLink.getAttribute('href') !== videoHref) {
            videosLink.setAttribute('href', videoHref);
          }
        }
      }
    }

    if (!boundPhotosControls.has(nativeLink)) {
      boundPhotosControls.add(nativeLink);
      nativeLink.addEventListener('click', e => {
        if (isExecutingSwitch || isForwardingVideoNavigation || isModifiedClick(e)) return;

        log('[Click] Photos tab clicked');
        const currentInfo = getProfilePathInfo();
        pendingTargetMode = 'photos';

        if (!currentInfo || !currentInfo.isMedia) {
          // 从其它标签进入 /media，放行原生 SPA 导航，由 handleMediaNavigation 接管切换
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        queueMicrotask(() => ensureMode('photos'));
      });
    }

    mountedState = {
      tablist,
      photosWrapper: nativeWrapper,
      nativeLink,
      videosWrapper,
      username: info.username,
      isMedia: info.isMedia,
    };
    updateTabVisuals();
  }

  // =========================================================================
  // 7. 进入 /<用户名>/media 时的自动模式同步（保留返回滚动位置）
  // =========================================================================
  function handleMediaNavigation() {
    const info = getProfilePathInfo();
    if (!info) {
      // 在帖子详情弹层期间保留 lastHandledPath，返回时避免重复点击导致丢失滚动位置
      if (!isTweetDetailPath()) lastHandledPath = '';
      return;
    }

    const currentPath = window.location.pathname;
    if (info.isMedia) {
      const urlMode = getMediaModeFromUrl();
      if (lastHandledPath !== currentPath) {
        const nativeTab = getNativeMediaControl(getProfileTablist(info), info);
        // pathname 可能先于新版下拉按钮激活；未激活时点击会触发导航而非展开菜单
        if (!nativeTab || nativeTab.matches('[role="tab"][data-orientation]:not([data-active])')) {
          return;
        }

        lastHandledPath = currentPath;
        const target = pendingTargetMode || urlMode || config.defaultMediaType || 'photos';
        log(`[Navigation] Entered /media. urlMode=${urlMode}, target=${target}`);

        if (target === 'photos') {
          if (urlMode === 'photos') {
            currentActiveMode = 'photos';
            pendingTargetMode = null;
            updateTabVisuals();
          } else {
            ensureMode('photos');
          }
        } else {
          if (urlMode === 'photos') {
            ensureMode('videos');
          } else {
            // 新版 X /media 默认即为视频视图（或 URL 已是 ?filter=video）
            currentActiveMode = 'videos';
            pendingTargetMode = null;
            updateTabVisuals();
          }
        }
      } else if (urlMode && urlMode !== currentActiveMode && !isExecutingSwitch) {
        // 浏览器前进/后退切换了 ?filter=photo 与 ?filter=video 时同步激活下划线
        currentActiveMode = urlMode;
        updateTabVisuals();
      }
    } else {
      lastHandledPath = '';
      updateTabVisuals();
    }
  }

  // =========================================================================
  // 8. SPA 路由监听与统一 DOM 观察器
  // =========================================================================
  function hookHistory(method) {
    const orig = history[method];
    if (typeof orig !== 'function') return;
    history[method] = function (...args) {
      const ret = orig.apply(this, args);
      window.dispatchEvent(new Event('xpv-location-change'));
      return ret;
    };
  }
  hookHistory('pushState');
  hookHistory('replaceState');

  window.addEventListener('popstate', () => {
    window.dispatchEvent(new Event('xpv-location-change'));
  });

  window.addEventListener('xpv-location-change', () => {
    mountedState = null;
    // 路由切换后立刻在下一帧同步标签，不再额外等待 80ms 造成可见位置跳动
    scheduleTabSync({ leading: true });
    setTimeout(() => {
      syncProfileTabs();
      handleMediaNavigation();
    }, 80);
  });

  let tabsRafId = 0;
  let tabsDebounceTimer = null;

  function runTabSyncNow() {
    syncProfileTabs();
    if (!isExecutingSwitch) {
      handleMediaNavigation();
    }
  }

  function scheduleTabSync({ leading = false } = {}) {
    const info = getProfilePathInfo();
    // 非个人主页（如 /home、/i/history/likes）绝不触发标签栏 DOM 扫描
    if (!info) {
      if (!isTweetDetailPath()) lastHandledPath = '';
      return;
    }

    // 标签尚未挂载时走首帧 rAF（<16ms）立刻分裂，彻底消除原 100ms 防抖饥饿造成的刷新跳动
    if (leading || !isTabsAlreadyMounted(info)) {
      if (!tabsRafId) {
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn => setTimeout(fn, 0));
        tabsRafId = raf(() => {
          tabsRafId = 0;
          runTabSyncNow();
        });
      }
      return;
    }

    if (tabsDebounceTimer) return;
    tabsDebounceTimer = setTimeout(() => {
      tabsDebounceTimer = null;
      runTabSyncNow();
    }, 120);
  }

  const observer = new MutationObserver(mutations => {
    let tabsMayHaveChanged = false;
    const onProfileRoute = Boolean(getProfilePathInfo());

    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.attributeName === 'src' || m.attributeName === 'srcset') {
          fixImageElement(m.target);
        } else if (m.attributeName === 'data-active' && onProfileRoute) {
          mountedState = null;
          tabsMayHaveChanged = true;
        }
      } else if (m.type === 'childList') {
        if (config.forceJpg) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) scanImages(node);
          }
        }
        if (onProfileRoute && !tabsMayHaveChanged) {
          const t = m.target;
          // 帖文流滚动（<article> 内部变化）不会改变顶部个人页标签栏，直接跳过
          if (t && t.nodeType === 1 && !t.closest?.('article, [data-x-custom-tab="true"]')) {
            tabsMayHaveChanged = true;
          }
        }
      }
    }
    if (tabsMayHaveChanged) scheduleTabSync();
  });

  function start() {
    installStyle();
    scanImages(document);
    syncProfileTabs();
    handleMediaNavigation();
    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'data-active'],
    });
  }

  let started = false;
  function ensureStarted() {
    if (started || !document.documentElement) return;
    started = true;
    start();
  }

  ensureStarted();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      ensureStarted();
      installStyle();
      scanImages(document);
      syncProfileTabs();
      handleMediaNavigation();
    }, { once: true });
  }
  window.addEventListener('pageshow', () => {
    scanImages(document);
    scheduleTabSync();
  });

  log('x-photos-videos-jpg v2.1.0 initialized.');
})();
