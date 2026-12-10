import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [react()],
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        // Keep the shared engine independent of reader and editor UI changes.
        manualChunks: {
          'pdf-core': ['pdfjs-dist'],
          'pdf-viewer': ['pdfjs-dist/web/pdf_viewer.mjs'],
        },
      },
    },
  },
  server: {
    port: 5174,
    watch: {
      ignored: ['**/release/**', '**/storage/**', '**/bin/**'],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/uploads': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      }
    }
  }
});
