import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The pages live in web/ and are built into web/dist, which the server serves.
export default defineConfig({
  root: 'web',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    // This project deletes nothing, the build included. Files from earlier
    // builds stay beside the new ones; index.html always names the newest.
    emptyOutDir: false,
  },
});
