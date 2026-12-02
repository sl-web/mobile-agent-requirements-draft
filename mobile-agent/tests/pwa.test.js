/**
 * PWA 可安装性测试。
 * 这些点一旦出错，表现是「页面能开但装不上」，浏览器不会报明显错误，
 * 所以必须用测试兜住，而不是靠人眼点。
 */
import assert from 'node:assert/strict';
import https from 'node:https';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { startServer } from '../apps/control-plane/src/index.js';
import { seed } from '../scripts/seed.js';

const t = (name, fn) => ({ name, fn });
const WEB = join(import.meta.dirname, '..', 'apps', 'mobile-web');

/** 用 https 直连，便于传入自定义 CA 做真实证书校验 */
function httpsGet(port, path, ca) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path, ca, servername: 'localhost' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 读 PNG 的宽高（IHDR 紧跟在 8 字节签名后） */
function pngSize(buf) {
  assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', '不是合法 PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/** 从 sw.js 源码里提取预缓存清单 */
function shellList() {
  const src = readFileSync(join(WEB, 'sw.js'), 'utf8');
  const block = src.match(/const SHELL = \[([\s\S]*?)\];/);
  assert.ok(block, 'sw.js 里找不到 SHELL 清单');
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

async function withServer(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-pwa-'));
  seed({ dataDir, quiet: true });
  const cp = await startServer({ dataDir, port: 0, silent: true });
  try {
    return await fn(`http://127.0.0.1:${cp.port}`, cp);
  } finally {
    await cp.stop();
  }
}

export default [
  t('manifest：安装所需的字段齐全', () => {
    const m = JSON.parse(readFileSync(join(WEB, 'manifest.webmanifest'), 'utf8'));
    for (const k of ['name', 'short_name', 'start_url', 'display', 'icons']) {
      assert.ok(m[k], `manifest 缺少 ${k}`);
    }
    // standalone 决定装到主屏后有没有地址栏
    assert.equal(m.display, 'standalone');
    assert.equal(m.start_url, '/');
    assert.ok(m.theme_color && m.background_color, '缺少主题色/背景色');
    assert.ok(Array.isArray(m.icons) && m.icons.length >= 2, '图标少于 2 个');
  }),

  t('manifest：图标文件存在且尺寸与声明一致', () => {
    const m = JSON.parse(readFileSync(join(WEB, 'manifest.webmanifest'), 'utf8'));
    for (const icon of m.icons) {
      const file = join(WEB, icon.src.replace(/^\//, ''));
      assert.ok(existsSync(file), `${icon.src} 不存在`);
      const { w, h } = pngSize(readFileSync(file));
      const [dw, dh] = icon.sizes.split('x').map(Number);
      assert.equal(w, dw, `${icon.src} 实际宽 ${w} 与声明 ${dw} 不符`);
      assert.equal(h, dh, `${icon.src} 实际高 ${h} 与声明 ${dh} 不符`);
    }
    // Android 必装 192 与 512，缺任一都可能导致无法安装
    const sizes = m.icons.map((i) => i.sizes);
    assert.ok(sizes.includes('192x192'), '缺少 192x192');
    assert.ok(sizes.includes('512x512'), '缺少 512x512');
    // maskable 让图标在圆形/异形裁切下不被切掉关键部分
    assert.ok(m.icons.some((i) => (i.purpose ?? '').includes('maskable')), '缺少 maskable 图标');
  }),

  t('service worker：预缓存清单每一项都真的可访问', async () => {
    // 这里是最容易踩的坑：cache.addAll 遇到任一 404 会让 install 整体 reject，
    // 结果是 service worker 装不上，PWA 因此不可安装，而浏览器提示非常含糊。
    await withServer(async (base) => {
      for (const path of shellList()) {
        const res = await fetch(base + path);
        assert.equal(res.status, 200, `预缓存项 ${path} 返回 ${res.status}`);
      }
    });
  }),

  t('service worker：以可注册的 MIME 返回并声明根作用域', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/sw.js`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /javascript/, 'sw.js 的 MIME 必须是 JS，否则浏览器拒绝注册');
      assert.equal(res.headers.get('service-worker-allowed'), '/', '缺少作用域声明');
      assert.match(res.headers.get('cache-control') ?? '', /no-store/, 'sw.js 不能被缓存，否则更新不生效');
    });
  }),

  t('接口不进缓存：任务状态与审批必须来自服务端', () => {
    const src = readFileSync(join(WEB, 'sw.js'), 'utf8');
    assert.match(src, /startsWith\('\/v1\/'\)/, 'sw.js 必须显式跳过 /v1 接口');
    // 只缓存 GET，避免把审批这类写请求也吞掉
    assert.match(src, /req\.method !== 'GET'/, 'sw.js 必须只处理 GET');
  }),

  t('页面：manifest 与 apple 相关 meta 已挂载', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/`)).text();
      assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
      assert.match(html, /name="theme-color"/);
      assert.match(html, /apple-mobile-web-app-capable/, 'iOS 需要该 meta 才能全屏启动');
      assert.match(html, /apple-touch-icon/, 'iOS 主屏图标靠它');
      assert.match(html, /serviceWorker\.register/, '页面必须注册 service worker');
    });
  }),

  t('HTTPS：证书链可验证，且主机名匹配本机地址', async () => {
    const certDir = join(import.meta.dirname, '..', 'certs');
    const caPath = join(certDir, 'ca.crt');
    if (!existsSync(join(certDir, 'server.crt')) || !existsSync(caPath)) {
      // 没生成过证书就跳过：这是可选能力，不该让测试变红
      return;
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-pwa-tls-'));
    seed({ dataDir, quiet: true });
    const cp = await startServer({ dataDir, port: 0, silent: true, tlsDir: certDir, httpsPort: 0 });
    try {
      assert.ok(cp.httpsPort, '应启用 HTTPS 监听');
      const ca = readFileSync(caPath);

      // 带上 CA：应当成功，说明证书链与 SAN 都正确（这是手机能装 PWA 的前提）
      const ok = await httpsGet(cp.httpsPort, '/manifest.webmanifest', ca);
      assert.equal(ok.status, 200);
      assert.match(ok.body, /"display":\s*"standalone"/, 'HTTPS 侧返回的 manifest 内容不对');

      // 不带 CA：必须失败。若这里通过，说明证书校验形同虚设
      await assert.rejects(
        () => httpsGet(cp.httpsPort, '/manifest.webmanifest', undefined),
        /self.signed|certificate|unable to verify|SELF_SIGNED/i,
        'HTTPS 未校验证书，配置有误'
      );
    } finally {
      await cp.stop();
    }
  }),
];
