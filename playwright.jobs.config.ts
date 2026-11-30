import { defineConfig, devices } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const origin = 'http://127.0.0.1:5187';
export default defineConfig({
  testDir: './tests/browser', testMatch: 'jobs.spec.ts',
  fullyParallel: false, workers: 1, forbidOnly: true, retries: 0,
  timeout: 90000, expect: { timeout: 15000 },
  outputDir: join(tmpdir(), 'cadmium-jobs-results'),
  reporter: [['list'], ['json', { outputFile: join(tmpdir(), 'cadmium-jobs-results.json') }]],
  use: {
    baseURL: origin, browserName: 'chromium', serviceWorkers: 'block',
    screenshot: 'only-on-failure', trace: 'retain-on-failure',
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  projects: [
    { name: 'jobs-desktop', use: { viewport: { width: 1440, height: 1000 } } },
    { name: 'jobs-mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'node --import tsx tests/browser/jobs-server.ts', cwd: __dirname,
    url: `${origin}/jobs`, reuseExistingServer: false, timeout: 180000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15000 },
  },
});
