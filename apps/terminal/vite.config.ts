import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    "process.env": "{}",
  },
  build: {
    target: "es2022",
    sourcemap: false,
    minify: "esbuild",
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom", "wouter"],
          solana: ["@solana/web3.js"],
          "lightweight-charts": ["lightweight-charts"],
          radix: [
            "@radix-ui/react-dialog",
            "@radix-ui/react-popover",
            "@radix-ui/react-tooltip",
            "cmdk",
            "sonner",
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
