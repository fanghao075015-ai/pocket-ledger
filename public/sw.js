/**
 * 静态资源缓存 Service Worker
 *
 * 只做一件事：把带内容指纹的静态资源（bundle.*.js / app.*.css / 字体 / 图标）
 * 缓存到本地，之后打开直接从本地读，不再走网络。
 *
 * 刻意不缓存 HTML：
 * - index.html 永远走网络，所以版本永远是部署后的最新版本，不存在「打开看到旧页面」；
 * - 资源文件名本身带 contenthash，内容变了文件名就变，缓存永不错配。
 * 这样弱网下首屏 JS 全部来自本地，只有 1~2KB 的 HTML 需要联网。
 */
const CACHE = 'pocket-ledger-static-v1';
const MAX_ENTRIES = 60;      // 只留最近的 60 个资源，旧部署版本的残留会被挤掉
let putCount = 0;

/** 缓存条目超上限时，按插入顺序删最旧的（页面正在用的资源若被删也会重新联网取回） */
async function trim(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_ENTRIES) return;
  await Promise.all(keys.slice(0, keys.length - MAX_ENTRIES).map((k) => cache.delete(k)));
}
const ASSET_RE = /\.(?:js|css|woff2?|png|jpe?g|svg|ico)$/i;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 清掉历史版本缓存
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      const cache = await caches.open(CACHE);
      await trim(cache);
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 页面导航（HTML）一律走网络：保证拿到最新版本
  if (req.mode === 'navigate') return;
  if (!ASSET_RE.test(url.pathname)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) {
        // 命中即返回，后台顺手更新，避免缓存长期落后
        fetch(req)
          .then(async (res) => {
            if (res && res.ok) {
              await cache.put(req, res.clone());
              if (++putCount % 10 === 0) trim(cache);
            }
          })
          .catch(() => {});
        return hit;
      }
      const res = await fetch(req);
      if (res && res.ok) {
        await cache.put(req, res.clone());
        if (++putCount % 10 === 0) trim(cache);
      }
      return res;
    })()
  );
});
