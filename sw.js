/* FocusMobile Service Worker
 * 策略：
 *  - install：预缓存全部静态资源，装完立刻 skipWaiting()，不等旧页面关闭
 *  - activate：删掉所有非当前版本（focus-v1 / v2 …）的旧缓存，再 clients.claim() 接管页面
 *  - fetch：cache-first（离线优先），miss 时回源并补缓存
 *
 * 修改任何前端文件后，务必把 CACHE 版本号 +1，否则 iOS Safari 会一直吃旧缓存。
 */

const CACHE = 'focus-v9';

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './data.js',
  './sound.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // 单个资源失败不要整体安装失败
      await Promise.all(
        ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined)
        )
      );
      // 新 SW 立刻进入 activating，不再等待旧页面全部关闭
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 淘汰所有旧版本缓存（focus-v1、focus-v2 …）
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
      // 立刻接管已打开的页面；app.js 监听 controllerchange 后会自动刷新
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 导航：优先缓存里的外壳，断网也能起
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const shell = await cache.match('./index.html');
        if (shell) return shell;
        try {
          return await fetch(request);
        } catch {
          return new Response('离线且未缓存应用外壳', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // 静态资源：cache-first，miss 时回源并补缓存
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      try {
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
          cache.put(request, response.clone()).catch(() => undefined);
        }
        return response;
      } catch {
        return new Response('', { status: 504, statusText: 'offline' });
      }
    })()
  );
});
