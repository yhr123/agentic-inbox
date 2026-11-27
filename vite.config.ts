// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

// [LOCAL] The Vite plugin normally opens a *remote* bindings proxy, which
// requires a logged-in wrangler session. `LOCAL_BINDINGS=1 npm run dev` forces
// Miniflare's local emulation instead, so the app (and the E2E smoke test in
// docs/TESTING.md) can run on a machine with no Cloudflare credentials.
const localBindings = process.env.LOCAL_BINDINGS === "1";

export default defineConfig({
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      ...(localBindings ? { remoteBindings: false } : {}),
    }),
    tailwindcss(),
    reactRouter(),
    tsconfigPaths(),
  ],
});
