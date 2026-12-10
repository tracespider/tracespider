import { createRollupPlugin, type TraceSpiderRollupPlugin } from './rollup.js';
import { PLUGIN_NAME, publicPathPrefix, type PluginOptions } from './plugin.js';

export type { PluginOptions } from './plugin.js';

interface ResolvedConfig { base?: string; build?: { sourcemap?: boolean | 'inline' | 'hidden'; ssr?: unknown } }

export interface TraceSpiderVitePlugin extends TraceSpiderRollupPlugin {
  apply: 'build';
  enforce: 'post';
  configResolved(config: ResolvedConfig): void;
}

/**
 * Adds debug IDs to the client build and uploads its source maps. Set `build.sourcemap` to `'hidden'` so the maps are
 * generated without being referenced from the deployed scripts. Server-side (SSR) builds are left unchanged.
 */
export function tracespiderVite(options: PluginOptions = {}): TraceSpiderVitePlugin {
  let base: string | undefined;
  let ssr = false;
  const plugin = createRollupPlugin(options, {
    urlPrefix: () => base,
    skip: (context) => ssr || (context as { environment?: { config?: { consumer?: string } } } | undefined)?.environment?.config?.consumer === 'server',
  });
  return {
    ...plugin,
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      base = publicPathPrefix(config.base);
      ssr = Boolean(config.build?.ssr);
      if (!ssr && !config.build?.sourcemap && options.inject !== false) {
        console.warn(`[${PLUGIN_NAME}] build.sourcemap is off, so there are no source maps to process. Set it to 'hidden'.`);
      }
    },
  };
}

export default tracespiderVite;
