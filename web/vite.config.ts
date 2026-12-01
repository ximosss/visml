import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api/vis/v1': {
        target: process.env.VISML_API_TARGET || 'http://127.0.0.1:7861',
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
