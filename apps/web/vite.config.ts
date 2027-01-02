import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';

// During dev, proxy all /api/* and /gateway requests to the API server. This
// lets us run the web client on :5173 and the API on :3000 while keeping the
// app code blissfully unaware (it just hits same-origin paths).

/**
 * SW build-stamp plugin.
 * ----------------------
 * Substitutes `__BUILD_VERSION__` in `public/sw.js` with a unique
 * per-build identifier so each deploy gets its own cache name. The
 * stamp is the build-time epoch milliseconds — guaranteed monotonic
 * and unique across deploys without needing a CI-injected git SHA.
 *
 * In dev (vite serve), the file is served from disk untouched and the
 * SW isn't typically registered (we register on production builds
 * only via main.tsx); the literal `__BUILD_VERSION__` string is
 * harmless in that case.
 *
 * The plugin hooks `transformIndexHtml`'s sibling for static assets
 * via the `closeBundle` step: after Vite has copied `public/sw.js`
 * to `dist/`, we rewrite it with the substituted version. This keeps
 * the source in `public/` clean (no Vite-isms in plain JS).
 */
function swVersionPlugin(): Plugin {
  const version = `${Date.now()}`;
  return {
    name: 'zekktris-sw-version',
    apply: 'build',
    closeBundle: {
      order: 'post',
      handler() {
        const path = 'dist/sw.js';
        try {
          const original = readFileSync(path, 'utf-8');
          const next = original.replace(/__BUILD_VERSION__/g, version);
          if (next !== original) {
            writeFileSync(path, next, 'utf-8');
          }
        } catch {
          // Build proceeds even if the sw isn't found — we don't want
          // to fail a build over a missing optional file.
        }
      },
    },
  };
}

/**
 * Dev-only: drop the Content-Security-Policy meta from index.html. The
 * production policy (script-src/style-src 'self') would block the inline
 * React-refresh preamble and the <style> tags Vite's dev server injects for
 * CSS/HMR. `vite build` and `vite preview` keep it.
 */
function stripCspInDevPlugin(): Plugin {
  return {
    name: 'zekktris-strip-csp-in-dev',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/, '');
    },
  };
}

/** When it was built, "20270102.0135" (UTC): the website's version. */
const builtAt = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '.');

export default defineConfig({
  define: { __BUILT_AT__: JSON.stringify(builtAt) },
  plugins: [react(), swVersionPlugin(), stripCspInDevPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
      '/cdn': { target: 'http://localhost:3000', changeOrigin: true },
      '/gateway': {
        target: 'ws://localhost:3000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    // Two chunks sit in the ~500–560 KB range: the eager app chunk (index,
    // ~555 KB / ~150 KB gzip — lazy-loading the heavy modals already pulled it
    // down from ~675 KB) and livekit-client (~510 KB), which is third-party and
    // lazy (dynamic import in voice.ts, fetched only on voice join) and not
    // splittable further. We deliberately do NOT carve a separate vendor chunk
    // out of index — that reintroduces a React init-order crash (see the
    // manualChunks note below). Set the warning above both so it still flags
    // genuine new growth without nagging about these two known chunks.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        /**
         * React apart from the app, so that browsers keep it across deploys:
         * the app's file changes its name with every one, React's only when
         * React is updated. Everything else stays where the bundler puts it,
         * with whatever imports it. LiveKit is loaded on joining a call
         * (dynamic import in voice.ts) and so has a file of its own.
         */
        codeSplitting: {
          groups: [{ name: 'react-vendor', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
});
