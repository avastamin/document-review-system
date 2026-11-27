import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development, /api is proxied to the API like nginx does in Docker,
// so the app always calls same-origin /api/... paths.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": { target: "http://localhost:3000", rewrite: (path) => path.replace(/^\/api/, "") },
    },
  },
});
