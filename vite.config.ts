import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { defineConfig } from "vite";

// Tauri devUrl 固定为 http://127.0.0.1:5173（见 src-tauri/tauri.conf.json）
export default defineConfig({
  plugins: [
    react(),
    // Excalidraw 0.18 字体资产本地化：包内 dist/prod/fonts/<Family>/*.woff2
    // 会被运行时按 window.EXCALIDRAW_ASSET_PATH（见 index.html）拼接为
    // /excalidraw-assets/fonts/... 请求，离线可用（图标与语言包已内联进
    // bundle，走 vite 静态导入，无需拷贝）。dev 与 build 均由该插件生效。
    viteStaticCopy({
      targets: [
        {
          src: "node_modules/@excalidraw/excalidraw/dist/prod/fonts",
          dest: "excalidraw-assets",
        },
      ],
    }),
  ],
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
