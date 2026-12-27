import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** Builds the console that ships in the package and runs on your computer. */
export default defineConfig({
  root: 'web',
  plugins: [
    react(),
    {
      name: 'console-is-the-index',
      enforce: 'post',
      generateBundle(_, bundle) {
        const page = bundle['console.html']
        if (page) page.fileName = 'index.html'
      },
    },
  ],
  build: { outDir: '../dist/console', emptyOutDir: true, rollupOptions: { input: 'web/console.html' } },
})
