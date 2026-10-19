import type { NextConfig } from 'next';
const config: NextConfig = {
  // Isolate a serving build from parallel dev/build sessions in this workspace.
  distDir: process.env.CADMIUM_DIST_DIR ?? '.next',
  // Opt-in for containers only; leave the existing Vercel build contract intact.
  ...(process.env.CADMIUM_STANDALONE === '1' ? { output: 'standalone' as const } : {}),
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
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ] }];
  },
};
export default config;