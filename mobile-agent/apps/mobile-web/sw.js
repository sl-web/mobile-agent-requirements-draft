// PWA service worker：外壳秒开 + 断网可用
// 策略说明：
//   /v1/* 接口  → 完全不拦截（审批、状态必须以服务端为准，绝不能吃缓存）
//   导航请求    → network-first，断网时回退缓存的首页
//   静态资源    → stale-while-revalidate（先给缓存求秒开，后台静默更新）
const CACHE = 'wb-shell-v1';

const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      // 任一资源 404 都不该让整个安装失败，降级为逐个缓存
      .catch(() =>
        caches.open(CACHE).then((cache) =>
          Promise.all(SHELL.map((u) => cache.add(u).catch(() => null)))
        )
      )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // 只处理同源 GET
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 接口不缓存：任务状态与审批必须来自服务端
  if (url.pathname.startsWith('/v1/')) return;

  // sw.js 自身永远走网络，否则无法更新
  if (url.pathname === '/sw.js') return;

  // 页面导航：优先网络（保证拿到最新前端），断网回退缓存
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() =>
          caches.match('/').then(
            (cached) =>
              cached ||
              new Response('<h1>当前离线</h1><p>请恢复网络后重试。</p>', {
                status: 503,
                headers: { 'content-type': 'text/html; charset=utf-8' },
              })
          )
        )
    );
    return;
  }

  // 静态资源：先给缓存（秒开），后台静默更新
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
