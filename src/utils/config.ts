import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { dexterPath } from './paths.js';
import { OPENAI_CODEX_MODEL_PREFIX } from './model.js';

const SETTINGS_FILE = dexterPath('settings.json');

// Map legacy model IDs to provider IDs for migration
const MODEL_TO_PROVIDER_MAP: Record<string, string> = {
  'gpt-5.3-codex': 'openai-codex',
  'gpt-5.3-codex-spark': 'openai-codex',
  'gpt-5.4-mini': 'openai-codex',
  'gpt-5.4': 'openai',
  'gpt-5.2': 'openai',
  'claude-sonnet-4-5': 'anthropic',
  'gemini-3': 'google',
};

// Deprecated model IDs to upgrade on load
const DEPRECATED_MODEL_UPGRADES: Record<string, string> = {
};

interface Config {
  provider?: string;
  modelId?: string;  // Selected model ID (e.g., "openai-codex:gpt-5.4", "ollama:llama3.1")
  model?: string;    // Legacy key, kept for migration
  memory?: {
    enabled?: boolean;
    embeddingProvider?: 'openai' | 'gemini' | 'ollama' | 'auto';
    embeddingModel?: string;
    maxSessionContextTokens?: number;
  };
  [key: string]: unknown;
}

const CODEX_RAW_MODEL_IDS = new Set([
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.2',
]);

function withCodexPrefix(modelId: string): string {
  return modelId.startsWith(OPENAI_CODEX_MODEL_PREFIX)
    ? modelId
    : `${OPENAI_CODEX_MODEL_PREFIX}${modelId}`;
}

function normalizeConfig(config: Config): boolean {
  let changed = false;

  if (config.model && !config.modelId) {
    config.modelId = config.model;
    changed = true;
  }

  if (config.modelId?.startsWith(OPENAI_CODEX_MODEL_PREFIX) && config.provider !== 'openai-codex') {
    config.provider = 'openai-codex';
    changed = true;
  }

  if (config.provider === 'openai-codex' && config.modelId && !config.modelId.startsWith(OPENAI_CODEX_MODEL_PREFIX)) {
    config.modelId = withCodexPrefix(config.modelId);
    changed = true;
  }

  if (!config.provider && config.modelId && CODEX_RAW_MODEL_IDS.has(config.modelId)) {
    config.provider = MODEL_TO_PROVIDER_MAP[config.modelId] ?? 'openai-codex';
    if (config.provider === 'openai-codex') {
      config.modelId = withCodexPrefix(config.modelId);
    }
    changed = true;
  }

  return changed;
}

export function loadConfig(): Config {
  if (!existsSync(SETTINGS_FILE)) {
    return {};
  }

  try {
    const content = readFileSync(SETTINGS_FILE, 'utf-8');
    let config = JSON.parse(content) as Config;

    // Upgrade deprecated model IDs (e.g. gpt-5.2 -> gpt-5.4)
    if (config.modelId && DEPRECATED_MODEL_UPGRADES[config.modelId]) {
      config.modelId = DEPRECATED_MODEL_UPGRADES[config.modelId];
      saveConfig(config);
    }

    if (normalizeConfig(config)) {
      saveConfig(config);
    }

    return config;
  } catch {
    return {};
  }
}

export function saveConfig(config: Config): boolean {
  try {
    const dir = dirname(SETTINGS_FILE);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(SETTINGS_FILE, JSON.stringify(config, null, 2));
    return true;
  } catch {
    return false;
  }
}

/**
 * Migrates legacy `model` setting to `provider` setting.
 * Called once on config load to ensure backwards compatibility.
 */
function migrateModelToProvider(config: Config): Config {
  // If already has provider, no migration needed
  if (config.provider) {
    return config;
  }

  // If has legacy model setting, convert to provider
  if (config.model) {
    const providerId = MODEL_TO_PROVIDER_MAP[config.model];
    if (providerId) {
      config.provider = providerId;
      if (providerId === 'openai-codex') {
        config.modelId = withCodexPrefix(config.model);
      }
      delete config.model;
      // Save the migrated config
      saveConfig(config);
    }
  }

  return config;
}

export function getSetting<T>(key: string, defaultValue: T): T {
  let config = loadConfig();
  
  // Run migration if accessing provider setting
  if (key === 'provider') {
    config = migrateModelToProvider(config);
  }
  
  return (config[key] as T) ?? defaultValue;
}

export function setSetting(key: string, value: unknown): boolean {
  const config = loadConfig();
  config[key] = value;
  
  // If setting provider, remove legacy model key
  if (key === 'provider' && config.model) {
    delete config.model;
  }
  
  return saveConfig(config);
}
