import { defineConfig } from '@playwright/test';
export default defineConfig({
  testIgnore: '**/jobs.spec.ts',
  testDir: './tests/browser', fullyParallel: false, workers: 1, timeout: 90000, expect: { timeout: 15000 },
  use: { baseURL: process.env.TEST_BASE_URL ?? 'http://localhost:5175', viewport: { width: 1440, height: 1000 },
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] }, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  reporter: [['list'], ['json', { outputFile: 'artifacts/verification/playwright-results.json' }]],
});