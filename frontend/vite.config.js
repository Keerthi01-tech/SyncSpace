// Vite configuration for the integrated COLLABSPACE project.
export default {
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:1234", changeOrigin: false },
      "^/([A-Za-z0-9_-]{3,40})/?$": { target: "ws://127.0.0.1:1234", changeOrigin: false, ws: true }
    }
  },
  build: {
    outDir: "../backend/public",
    emptyOutDir: true,
      rollupOptions: {
        input: { main: "index.html", studio: "studio.html", auth: "auth.html", workspace: "workspace.html", tools: "tools.html", sheets: "sheets.html", files: "files.html", fileEditor: "file-editor.html", document: "document.html", slides: "slides.html" }
    }
  }
};
