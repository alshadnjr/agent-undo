import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** Tells the browser to run and load only what comes with the page. The dev server needs more, so it is left out there. */
const contentPolicy = {
  name: 'content-policy',
  apply: 'build' as const,
  transformIndexHtml: () => [
    {
      tag: 'meta',
      injectTo: 'head-prepend' as const,
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content:
          "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
      },
    },
  ],
}

/** The website. */
export default defineConfig({
  root: 'web',
  base: './',
  plugins: [react(), contentPolicy],
  build: { outDir: '../site', emptyOutDir: true, rollupOptions: { input: 'web/index.html' } },
  // PGlite finds its own files next to its script, which bundling ahead of time would break.
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  preview: { port: 4180, strictPort: true },
})
