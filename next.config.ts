import type { NextConfig } from 'next';

const privateNoStore = { key: 'Cache-Control', value: 'private, no-store' };
const authHeaders = [{ key: 'Referrer-Policy', value: 'no-referrer' }, privateNoStore];
// URL-based workers use their script response's CSP, not the page's CSP.
// OpenCascade and the bundled glTF conversion dependencies generate JS at
// runtime. Allow that only on these build-owned script responses, not HTML.
const workerHeaders = [{ key: 'Content-Security-Policy', value: [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' data: blob:",
  "img-src 'self' data: blob:",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ') }];

const config: NextConfig = {
  // Isolate a serving build from parallel dev/build sessions in this workspace.
  distDir: process.env.CADMIUM_DIST_DIR ?? '.next',
  poweredByHeader: false,
  devIndicators: false,
  serverExternalPackages: ['occt-import-js'],
  webpack(config, { isServer, webpack }) {
    if (!isServer) {
      // glTF-Transform exports NodeIO and WebIO together. Only WebIO is used in workers.
      config.plugins.push(new webpack.NormalModuleReplacementPlugin(/^node:(fs|path)$/, (resource: { request: string }) => { resource.request = resource.request.replace(/^node:/, ''); }));
      config.resolve.fallback = { ...config.resolve.fallback, fs: false, path: false, canvas: false };
    }
    return config;
  },
  // Model bytes go directly to signed Storage URLs; only avatar/thumbnail
  // multipart requests need more than the small JSON limits in route helpers.
  experimental: { proxyClientMaxBodySize: 3 * 1024 * 1024 },
  async headers() {
    return [
      { source: '/:path*', headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
      ] },
      // Deploy behind an ingress that overwrites X-Forwarded-Proto with the
      // client-facing scheme. HTTP loopback must not advertise HSTS.
      { source: '/:path*', has: [{ type: 'header', key: 'x-forwarded-proto', value: 'https' }],
        headers: [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }] },
      { source: '/api/:path*', headers: [privateNoStore, {
        key: 'Content-Security-Policy', value: "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      }] },
      { source: '/auth/:path*', headers: authHeaders },
      { source: '/sign-in', headers: authHeaders },
      { source: '/settings/security', headers: authHeaders },
      { source: '/_next/static/chunks/:path*', headers: workerHeaders },
      { source: '/cad-import.worker.js', headers: workerHeaders },
    ];
  },
};
export default config;