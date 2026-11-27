import { defineConfig } from "vitest/config";

/**
 * Unit tests run in plain Node, deliberately *not* through the app's
 * `vite.config.ts`: that config loads the Cloudflare Vite plugin, which refuses
 * the `resolve.external` Node built-ins Vitest sets up for its SSR environment.
 *
 * The modules under test (spam scoring, MIME/mbox serialisation, SigV4 request
 * shaping, signed links) are intentionally platform-neutral, so Node is enough.
 * Anything that needs R2/DO semantics is covered by the manual checklist in
 * docs/TESTING.md instead.
 */
export default defineConfig({
	test: {
		include: ["tests/unit/**/*.test.ts"],
		environment: "node",
		globals: false,
	},
});
