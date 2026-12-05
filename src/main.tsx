import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { TagStyleProvider } from "./hooks";
import "./hooks/useBodyTypography";
import "./hooks/useInterfaceTypography";
import "./styles/index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // 桌面本地库：窗口重新聚焦时不打断正在编辑的内容
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("找不到 #root 挂载点");
}

// Android needs the native editing menu for long-press paste in input fields.
document.addEventListener("contextmenu", (event) => {
  if (
    /Android/i.test(navigator.userAgent) &&
    event.target instanceof Element &&
    event.target.closest('input, textarea, [contenteditable=""], [contenteditable="true"]')
  ) {
    return;
  }
  event.preventDefault();
}, true);

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TagStyleProvider>
        <App />
      </TagStyleProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
