import { defineConfig } from 'vite';
import { resolve } from 'path';

/**
 * Content script bundle (selection overlay).
 *
 * Content scripts are classic scripts: Chrome cannot load an ES module or a
 * shared chunk into a page. This config therefore inlines everything the
 * overlay needs into a single IIFE. It runs as a second build step after
 * vite.config.ts (which must not empty dist/).
 */
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    target: 'es2022',
    minify: false,
    sourcemap: true,
    lib: {
      entry: resolve(__dirname, 'src/content/selection.ts'),
      name: 'QuickOCRSelection',
      formats: ['iife'],
      fileName: () => 'content-selection.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
