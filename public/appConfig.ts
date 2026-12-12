import { apiFetch } from "./apiClient";

export interface AppConfig {
  devTools?: boolean;
  defaultMockMode?: boolean;
}

/** Config is a progressive enhancement, so never wait on it for long. */
export const APP_CONFIG_TIMEOUT_MS = 1500;

export interface LoadAppConfigOptions {
  timeoutMs?: number;
  fetchConfig?: (signal: AbortSignal) => Promise<AppConfig>;
}

/**
 * Loads runtime config in the background. Resolves with an empty config instead
 * of rejecting when the request fails or exceeds the timeout, so startup and
 * deep-link restoration can proceed without waiting for `/api/config`.
 */
export async function loadAppConfig(options: LoadAppConfigOptions = {}): Promise<AppConfig> {
  const timeoutMs = options.timeoutMs ?? APP_CONFIG_TIMEOUT_MS;
  const fetchConfig =
    options.fetchConfig ??
    ((signal: AbortSignal) =>
      apiFetch<AppConfig>("/api/config", {
        retries: 0,
        signal,
      }));

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      fetchConfig(controller.signal),
      new Promise<AppConfig>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({});
        }, timeoutMs);
      }),
    ]);
  } catch {
    return {};
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ResolvedMockState {
  showDevTools: boolean;
  isMockMode: boolean;
}

/**
 * Combines server config with the URL's explicit mock flag. An explicit
 * `?mock=1` deep link wins so mock/search links keep working even if config is
 * slow or unavailable; `currentMockMode` preserves a manual toggle.
 */
export function resolveMockState(
  config: AppConfig | null | undefined,
  urlMockParam: boolean,
  currentMockMode = false
): ResolvedMockState {
  return {
    showDevTools: Boolean(config?.devTools),
    isMockMode: Boolean(config?.defaultMockMode || urlMockParam || currentMockMode),
  };
}
