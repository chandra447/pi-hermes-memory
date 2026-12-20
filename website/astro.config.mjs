// @ts-check
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import press from "@fumapress/astro";

export default defineConfig({
  site: "https://chandra447.github.io",
  base: "/pi-hermes-memory",
  integrations: [
    press({
      collections: { docs: { dir: "content" } },
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
