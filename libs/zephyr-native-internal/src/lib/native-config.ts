import type { ZephyrConfig } from 'zephyr-agent';

/**
 * `embedRemotes` in `zephyr.config.*`: embed the resolved remotes in production app
 * builds.
 */
export type EmbedRemotesConfig =
  | boolean
  | {
      /** Remote names, at any level, that are not embedded. */
      exclude?: string[];
      /**
       * Levels of remotes to embed. 1 (the default) embeds the remotes the host declares,
       * 2 also embeds the remotes those remotes declare, and so on. A remote reached
       * twice is embedded once, so cycles end.
       */
      depth?: number;
    };

/** Fields of `zephyr.config.*` that the React Native integrations (Metro, Re.Pack) accept. */
export interface ZephyrNativeConfig extends ZephyrConfig {
  /**
   * Production builds download every declared remote, as resolved for the build target,
   * and ship it inside the app as the offline last resort. Metro apps also need
   * zephyr-native-cache; Re.Pack apps need @callstack/repack 5.1+.
   */
  embedRemotes?: EmbedRemotesConfig;
}
