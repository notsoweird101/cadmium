import { defineConfig, devices } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export default defineConfig({
  testDir: './browser', testMatch: 'jobs.spec.ts', fullyParallel: false, workers: 1, timeout: 90000,
  expect: { timeout: 15000 }, outputDir: join(tmpdir(), 'cadmium-jobs-results'), reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:5187', screenshot: 'only-on-failure', trace: 'retain-on-failure', launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } },
  projects: [{ name: 'jobs-desktop', use: { viewport: { width: 1440, height: 1000 } } }, { name: 'jobs-mobile', use: { ...devices['Pixel 7'] } }],
  webServer: { command: './node_modules/.bin/tsx tests/browser/jobs-server.ts', cwd: join(__dirname, '..'), url: 'http://127.0.0.1:5187/jobs', reuseExistingServer: false, timeout: 180000, gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 } },
});
