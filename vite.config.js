import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    target: 'esnext',
    outDir: 'dist',
    chunkSizeWarningLimit: 2000,
  },
  optimizeDeps: {
    include: ['pdf-lib', 'pdfjs-dist'],
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
});
