import { getCollection } from "astro:content";
import { toFumadocsSource } from "@fumadocs/astro/source";
import { createPress } from "@fumapress/astro/config";

export default createPress(
  toFumadocsSource(await getCollection("docs"), await getCollection("meta")),
).config({
  site: {
    name: "Pi Hermes Memory",
    git: { user: "chandra447", repo: "pi-hermes-memory", branch: "main", rootDir: "website" },
  },
});
