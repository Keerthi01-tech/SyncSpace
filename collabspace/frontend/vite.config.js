// Vite configuration for the integrated COLLABSPACE project.
export default {
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:1234", changeOrigin: true }
    }
  },
  build: {
    outDir: "../backend/public",
    emptyOutDir: true,
    rollupOptions: {
      input: { main: "index.html", studio: "studio.html" }
    }
  }
};
