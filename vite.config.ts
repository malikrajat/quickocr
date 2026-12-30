import { defineConfig } from 'vite';
import { resolve } from 'path';

/**
 * Chrome extension bundle.
 *
 * Module bundle for the service worker, settings page and offscreen OCR host.
 *
 * Extension pages load these as <script type="module">, so they may share chunks.
 * The content script is built separately (vite.content.config.ts) because a
 * classic content script cannot import a chunk.
 */
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        'service-worker': resolve(__dirname, 'src/service-worker.ts'),
        settings: resolve(__dirname, 'src/settings/settings.ts'),
        'setup-test': resolve(__dirname, 'src/setup-test/setup-test.ts'),
        offscreen: resolve(__dirname, 'src/offscreen.ts'),
      },
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
    minify: false, // store reviewers and users can read exactly what ships
    sourcemap: true,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
});
