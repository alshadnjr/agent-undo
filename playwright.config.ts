import { defineConfig, devices } from '@playwright/test'

const all = !process.env.QUICK
// Test machines have no graphics card, so the 3D is drawn by the processor.
const gl = {
  launchOptions: {
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    // For machines that come with a browser of their own.
    ...(process.env.CHROMIUM_PATH && { executablePath: process.env.CHROMIUM_PATH }),
  },
}

export default defineConfig({
  testDir: 'test/browser',
  testMatch: '*.spec.ts',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { baseURL: 'http://localhost:4180' },
  webServer: { command: 'npx vite preview', url: 'http://localhost:4180', reuseExistingServer: !process.env.CI },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], ...gl } },
    { name: 'phone', use: { ...devices['Pixel 7'], ...gl } },
    ...(all
      ? [
          { name: 'safari', use: devices['Desktop Safari'] },
          { name: 'iphone', use: devices['iPhone 15'] },
          {
            name: 'firefox',
            use: {
              ...devices['Desktop Firefox'],
              launchOptions: { firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.forbid-software': false } },
            },
          },
        ]
      : []),
  ],
})
