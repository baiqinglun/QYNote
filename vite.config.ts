import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Tauri devUrl 固定为 http://127.0.0.1:5173（见 src-tauri/tauri.conf.json）
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Tauri 工程根下含 src-tauri/target：Rust 构建期间文件被锁定，
    // vite 监视器会 EBUSY 崩溃，必须排除
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "chrome105",
    outDir: "dist",
  },
});
