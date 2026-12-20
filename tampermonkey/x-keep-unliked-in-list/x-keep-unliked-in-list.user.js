// ==UserScript==
// @name         X 喜欢列表取消点赞原地保留
// @name:en      X Keep Unliked Posts in Place
// @namespace    https://github.com/BAKE-bread/scripts-toolbox
// @version      1.0.0
// @description  在 X（Twitter）喜欢列表中取消点赞时，阻止帖子从当前列表瞬间消失，仅取消红心并原地保留，方便就地重新点赞或继续浏览。
// @description:en Keep unliked posts in place on X (Twitter) likes timelines instead of vanishing immediately, toggling only the heart state so you can re-like in place.
// @author       BAKE-bread
// @license      MIT
// @homepageURL  https://github.com/BAKE-bread/scripts-toolbox/tree/main/tampermonkey/x-keep-unliked-in-list
// @supportURL   https://github.com/BAKE-bread/scripts-toolbox/issues
// @updateURL    https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-keep-unliked-in-list/x-keep-unliked-in-list.user.js
// @downloadURL  https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-keep-unliked-in-list/x-keep-unliked-in-list.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  const GUARD_KEY = '__xKeepUnlikedInListV1__';
  if (window[GUARD_KEY]) return;
  window[GUARD_KEY] = true;

  const PATCHED_RELAY_PROTO = Symbol('xKeepUnlikedPatchedRelay');
  const PATCHED_REDUX_STORE = Symbol('xKeepUnlikedPatchedRedux');

  const LIKE_CLICK_WINDOW_MS = 10000;
  const MAX_FIBER_NODES = 30000;
  const RESERVED_PATHS = new Set([
    'home', 'explore', 'notifications', 'messages', 'settings', 'i', 'search',
    'compose', 'intent', 'login', 'logout', 'signup', 'tos', 'privacy', 'jobs',
    'hashtag', 'lists', 'bookmarks', 'communities', 'premium', 'grok', 'download',
    'articles', 'chat', 'calls', 'money', 'history', 'account', 'about', 'x',
  ]);

  // ---------------------------------------------------------------------------
  // 1. 路由判定：区分喜欢列表页、从喜欢列表点开的帖子详情页、以及其它页面
  // ---------------------------------------------------------------------------
  let lastNonDetailWasLikes = false;
  let lastLikeInteractionAt = 0;

  function isLikesRoute(pathname = location.pathname) {
    const clean = String(pathname || '').replace(/\/+$/, '');
    if (/^\/i\/history\/likes$/i.test(clean)) return true;
    const parts = clean.split('/').filter(Boolean);
    if (parts.length === 2 && parts[1].toLowerCase() === 'likes') {
      const user = parts[0].toLowerCase();
      return /^[a-z0-9_]{1,15}$/i.test(user) && !RESERVED_PATHS.has(user);
    }
    return false;
  }

  function isTweetDetailRoute(pathname = location.pathname) {
    const clean = String(pathname || '').replace(/\/+$/, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 3 && parts[1].toLowerCase() === 'status') return true;
    if (parts.length >= 4 && parts[0].toLowerCase() === 'i' && parts[1].toLowerCase() === 'web' && parts[2].toLowerCase() === 'status') {
      return true;
    }
    return false;
  }

  function updateRouteState(pathname = location.pathname) {
    if (isLikesRoute(pathname)) {
      lastNonDetailWasLikes = true;
    } else if (!isTweetDetailRoute(pathname)) {
      lastNonDetailWasLikes = false;
    }
  }

  function shouldKeepInLikesList() {
    updateRouteState();
    return isLikesRoute() || (isTweetDetailRoute() && lastNonDetailWasLikes);
  }

  updateRouteState();

  // 监听 SPA 路由切换
  function hookHistoryMethod(method) {
    const orig = history[method];
    if (typeof orig !== 'function') return;
    history[method] = function (...args) {
      const ret = orig.apply(this, args);
      updateRouteState();
      scheduleDiscovery();
      return ret;
    };
  }
  hookHistoryMethod('pushState');
  hookHistoryMethod('replaceState');
  window.addEventListener('popstate', () => {
    updateRouteState();
    scheduleDiscovery();
  });

  // 记录喜欢/取消喜欢按钮交互时间，用于兜底层的语义拦截
  function isLikeButtonElement(el) {
    if (!(el instanceof Element)) return false;
    const btn = el.closest('button');
    if (!btn) return false;
    const testid = (btn.getAttribute('data-testid') || '').toLowerCase();
    if (testid === 'like' || testid === 'unlike') return true;
    const actionWrap = btn.closest('[data-engagement-action]');
    if (actionWrap && actionWrap.getAttribute('data-engagement-action') === 'like') return true;
    const label = btn.getAttribute('aria-label') || '';
    if (btn.hasAttribute('aria-pressed') && /(?:点赞|點讚|喜欢|喜歡|いいね|좋아요|like|j'aime|me gusta)/i.test(label)) {
      return true;
    }
    return false;
  }

  function markLikeInteraction(e) {
    if (!shouldKeepInLikesList()) return;
    if (isLikeButtonElement(e.target)) {
      lastLikeInteractionAt = Date.now();
      // 若尚未完成 hook（例如刚加载完页面就快速点击），立刻尝试挂载
      if (!relayPatched && !reduxPatched) {
        discoverAndPatch();
      }
    }
  }
  document.addEventListener('pointerdown', markLikeInteraction, true);
  document.addEventListener('click', markLikeInteraction, true);
  document.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ' || e.key === 'l' || e.key === 'L') && shouldKeepInLikesList()) {
      if (e.key === 'l' || e.key === 'L' || isLikeButtonElement(document.activeElement)) {
        lastLikeInteractionAt = Date.now();
        if (!relayPatched && !reduxPatched) discoverAndPatch();
      }
    }
  }, true);

  // ---------------------------------------------------------------------------
  // 2. 新版 X 前端（Relay）：拦截 favorites_by_time_timeline_v2 的移除/重插更新
  // ---------------------------------------------------------------------------
  let relayPatched = false;
  const FAVORITES_TIMELINE_RE = /favorites_by_time_timeline(?:_v\d+)?\b/;
  const LIKES_STORE_ID_RE = /(?:favorites_by_time_timeline|likesQuery)/i;

  function isFavoritesTimelineUpdater(updater) {
    if (typeof updater !== 'function') return false;
    try {
      const src = Function.prototype.toString.call(updater);
      return FAVORITES_TIMELINE_RE.test(src);
    } catch {
      return false;
    }
  }

  function wrapCommitUpdate(origCommitUpdate) {
    const wrapped = function commitUpdateGuarded(updater, ...rest) {
      if (shouldKeepInLikesList() && typeof updater === 'function') {
        // 第 1 层（精准命中）：新版 X 点赞按钮 onCompleted 对 favorites_by_time_timeline_v2
        // 执行的移除（取消点赞）与重插置顶（原地重新点赞）更新。
        // 仅跳过该时间线列表变更；点赞心形状态与计数由 mutation 的 optimisticUpdater/updater 正常维护。
        if (isFavoritesTimelineUpdater(updater)) {
          return undefined;
        }

        // 第 2 层（兜底防御）：若未来 X 重构了 updater 函数体导致源码不再直接出现字段名，
        // 在点赞按钮交互后的时间窗内，屏蔽对 favorites_by_time_timeline / likesQuery 记录的读取，
        // 使移除逻辑安全短路，同时不触碰 Tweet / 其它时间线记录。
        if (Date.now() - lastLikeInteractionAt <= LIKE_CLICK_WINDOW_MS) {
          const guardedUpdater = function (store) {
            if (store && typeof store.get === 'function') {
              const origGet = store.get;
              store.get = function (dataID) {
                if (typeof dataID === 'string' && LIKES_STORE_ID_RE.test(dataID)) {
                  return null;
                }
                return origGet.apply(this, arguments);
              };
              try {
                return updater.call(this, store);
              } finally {
                store.get = origGet;
              }
            }
            return updater.call(this, store);
          };
          return origCommitUpdate.call(this, guardedUpdater, ...rest);
        }
      }
      return origCommitUpdate.call(this, updater, ...rest);
    };
    wrapped[PATCHED_RELAY_PROTO] = true;
    return wrapped;
  }

  function patchRelayEnvironment(env) {
    if (!env || typeof env.commitUpdate !== 'function') return false;

    // 定位 commitUpdate 实际所在的原型（或实例自身），避免重复挂载
    let owner = env;
    while (owner && owner !== Object.prototype && !Object.prototype.hasOwnProperty.call(owner, 'commitUpdate')) {
      owner = Object.getPrototypeOf(owner);
    }
    if (!owner || owner === Object.prototype) owner = env;

    const current = owner.commitUpdate;
    if (typeof current !== 'function') return false;
    if (current[PATCHED_RELAY_PROTO]) {
      relayPatched = true;
      return true;
    }

    owner.commitUpdate = wrapCommitUpdate(current);
    relayPatched = true;
    return true;
  }

  // ---------------------------------------------------------------------------
  // 3. 旧版 X 前端（Redux）：若旧版也派发 likes 时间线条目删除动作，原地拦截
  // ---------------------------------------------------------------------------
  let reduxPatched = false;

  function isLegacyLikesEntryRemovalAction(action) {
    if (!action || typeof action !== 'object') return false;
    const type = typeof action.type === 'string' ? action.type : '';
    if (!/(?:DELETE|REMOVE)_ENTR/i.test(type)) return false;
    const timelineId = String(
      action.timelineId ||
      action.meta?.timelineId ||
      action.payload?.timelineId ||
      action.id ||
      ''
    );
    return /likes/i.test(timelineId);
  }

  function patchReduxStore(store) {
    if (!store || typeof store.dispatch !== 'function' || typeof store.getState !== 'function') return false;
    if (store.dispatch[PATCHED_REDUX_STORE]) {
      reduxPatched = true;
      return true;
    }
    const origDispatch = store.dispatch;
    const wrappedDispatch = function dispatchGuarded(action, ...rest) {
      if (
        shouldKeepInLikesList() &&
        Date.now() - lastLikeInteractionAt <= LIKE_CLICK_WINDOW_MS &&
        isLegacyLikesEntryRemovalAction(action)
      ) {
        return action;
      }
      return origDispatch.call(this, action, ...rest);
    };
    wrappedDispatch[PATCHED_REDUX_STORE] = true;
    store.dispatch = wrappedDispatch;
    reduxPatched = true;
    return true;
  }

  // ---------------------------------------------------------------------------
  // 4. 从 React Fiber 树发现 RelayEnvironment / Redux Store（挂载完成后自动停止观察）
  // ---------------------------------------------------------------------------
  function isRelayEnvCandidate(obj) {
    return (
      obj &&
      typeof obj === 'object' &&
      typeof obj.commitUpdate === 'function' &&
      typeof obj.getStore === 'function' &&
      typeof obj.executeMutation === 'function'
    );
  }

  function isReduxStoreCandidate(obj) {
    if (
      !obj ||
      typeof obj !== 'object' ||
      typeof obj.dispatch !== 'function' ||
      typeof obj.getState !== 'function' ||
      typeof obj.subscribe !== 'function'
    ) {
      return false;
    }
    try {
      const st = obj.getState();
      return Boolean(st && typeof st === 'object' && ('urt' in st || 'entities' in st || 'timelines' in st));
    } catch {
      return false;
    }
  }

  function getRootFibers() {
    const roots = [];
    const seen = new Set();
    const candidates = [];
    const reactRoot = document.getElementById('react-root');
    if (reactRoot) candidates.push(reactRoot);
    if (document.body) {
      candidates.push(document.body);
      for (const ch of document.body.children) candidates.push(ch);
    }
    for (const el of candidates) {
      if (!el || typeof el !== 'object') continue;
      let fk = null;
      try {
        const keys = Object.keys(el);
        for (let i = 0; i < keys.length; i++) {
          if (keys[i].startsWith('__reactContainer$') || keys[i].startsWith('__reactFiber$')) {
            fk = keys[i];
            break;
          }
        }
      } catch {
        continue;
      }
      if (!fk) continue;
      let rf = el[fk];
      while (rf && rf.return) rf = rf.return;
      if (rf && !seen.has(rf)) {
        seen.add(rf);
        roots.push(rf);
      }
    }
    return roots;
  }

  function discoverAndPatch() {
    if (relayPatched || reduxPatched) return true;
    const roots = getRootFibers();
    for (const rf of roots) {
      const visited = new Set();
      const stack = [rf];
      let steps = 0;
      while (stack.length && steps < MAX_FIBER_NODES) {
        const f = stack.pop();
        if (!f || visited.has(f)) continue;
        visited.add(f);
        steps++;

        const p = f.memoizedProps;
        if (p && typeof p === 'object') {
          const relayCands = [p.value?.environment, p.value, p.environment];
          for (let i = 0; i < relayCands.length; i++) {
            if (isRelayEnvCandidate(relayCands[i]) && patchRelayEnvironment(relayCands[i])) {
              stopDiscoveryObserver();
              return true;
            }
          }
          const reduxCands = [p.store, p.value?.store, p.value];
          for (let i = 0; i < reduxCands.length; i++) {
            if (isReduxStoreCandidate(reduxCands[i]) && patchReduxStore(reduxCands[i])) {
              stopDiscoveryObserver();
              return true;
            }
          }
        }

        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
      }
    }
    return false;
  }

  let discoveryObserver = null;
  let discoveryTimer = null;

  function stopDiscoveryObserver() {
    if (discoveryObserver) {
      discoveryObserver.disconnect();
      discoveryObserver = null;
    }
    if (discoveryTimer) {
      clearTimeout(discoveryTimer);
      discoveryTimer = null;
    }
  }

  function scheduleDiscovery() {
    if (relayPatched || reduxPatched) return;
    if (discoveryTimer) return;
    discoveryTimer = setTimeout(() => {
      discoveryTimer = null;
      discoverAndPatch();
    }, 150);
  }

  function startDiscovery() {
    if (discoverAndPatch()) return;
    if (!discoveryObserver && document.documentElement) {
      discoveryObserver = new MutationObserver(() => {
        if (relayPatched || reduxPatched) {
          stopDiscoveryObserver();
          return;
        }
        scheduleDiscovery();
      });
      discoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startDiscovery, { once: true });
  } else {
    startDiscovery();
  }
  window.addEventListener('load', scheduleDiscovery, { once: true });
})();
