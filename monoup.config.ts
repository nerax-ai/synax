import { defineConfig } from 'monoup';
import { resolve } from 'path';

const workspaceRoot = process.cwd();

export default defineConfig({
  monorepo: true,
  sourcemap: false,
  build: {
    main: false,
    typescript: {
      enabled: true,
      declaration: true,
      removeComments: false,
      paths: {
        '@nerax-ai/plugin': [resolve(workspaceRoot, '../nerax/packages/plugin/dist/index.d.ts')],
        '@synax-ai/sdk': [resolve(workspaceRoot, 'packages/sdk/dist/index.d.ts')],
        '@synax-ai/core': [resolve(workspaceRoot, 'packages/core/dist/index.d.ts')],
        '@synax-ai/server': [resolve(workspaceRoot, 'packages/server/dist/index.d.ts')],
        '@synax-ai/web': [resolve(workspaceRoot, 'packages/web/dist/index.d.ts')],
        'synax-ai': [resolve(workspaceRoot, 'packages/cli/dist/index.d.ts')],
      },
    },
    baseExternals: ['path', 'fs', 'crypto', 'stream', 'events', 'hono/cors', '@nerax-ai/plugin/contracts'],
  },
  outDir: 'dist',
});
