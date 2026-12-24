import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  root:fileURLToPath(new URL('.',import.meta.url)),plugins:[react()],
  server:{port:5173,strictPort:true,host:'127.0.0.1',proxy:{'/sandbox':{target:'http://127.0.0.1:3000',changeOrigin:true},'/api':{target:'http://127.0.0.1:3000',changeOrigin:true},'/docs':{target:'http://127.0.0.1:3000',changeOrigin:true},'/healthz':'http://127.0.0.1:3000'}},
  build:{outDir:'dist',emptyOutDir:true}
});
