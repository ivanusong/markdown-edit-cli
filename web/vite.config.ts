import { defineConfig, type Plugin } from 'vite';

function pruneLegacyKatexFonts(): Plugin {
  return {
    name: 'prune-legacy-katex-fonts',
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (/^assets\/KaTeX_.*\.(woff|ttf)$/.test(fileName)) {
          delete bundle[fileName];
          continue;
        }
        if (
          chunk.type === 'asset' &&
          fileName.endsWith('.css') &&
          typeof chunk.source === 'string'
        ) {
          chunk.source = chunk.source.replace(
            /,url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g,
            '',
          );
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [pruneLegacyKatexFonts()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3456',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3456',
        ws: true,
        changeOrigin: false,
      },
    },
  },
});
