import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** The website. */
export default defineConfig({
  root: 'web',
  base: './',
  plugins: [react()],
  build: { outDir: '../site', emptyOutDir: true, rollupOptions: { input: 'web/index.html' } },
  // PGlite finds its own files next to its script, which bundling ahead of time would break.
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  preview: { port: 4180, strictPort: true },
})
