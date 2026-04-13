import { AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { ToolCall } from '@langchain/core/messages/tool';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { TokenUsage } from '@/agent/types';
import { getSetting } from '@/utils/config';
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffortForCodexModel,
  stripOpenAICodexModelPrefix,
  type ReasoningEffortId,
} from '@/utils/model';
import { dexterPath } from '@/utils/paths';

const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const DEFAULT_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const FALLBACK_TOKEN_URL = 'https://auth0.openai.com/oauth/token';
const DEFAULT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const TOKEN_REFRESH_WINDOW_MS = 60_000;

interface StoredCodexAuth {
  openai_api_key?: string | null;
  chatgpt_account_id?: string | null;
  access_token: string;
  refresh_token?: string | null;
  id_token?: string | null;
  token_type?: string;
  scope?: string;
  client_id?: string | null;
  issued_at?: string;
  expires_at?: string | number | null;
  source?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
}

interface ResolvedCodexAuth {
  accessToken: string;
  accountId: string;
}

interface CodexMessageResult {
  message: AIMessage;
  usage?: TokenUsage;
}

interface CodexCallOptions {
  model: string;
  messages: BaseMessage[];
  tools?: StructuredToolInterface[];
  reasoningEffort?: ReasoningEffortId | string;
  signal?: AbortSignal;
}

interface ParsedResponse {
  text: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
}

let cachedAuth: StoredCodexAuth | null = null;

function cleanConfiguredSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.startsWith('your-')) return undefined;
  return trimmed;
}

function readJsonFile(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as unknown;
  } catch {
    return null;
  }
}

function jsonPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) return undefined;
  return pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((current, rawPart) => {
      if (current === undefined || current === null) return undefined;
      const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
      if (Array.isArray(current)) {
        const idx = Number(part);
        return Number.isInteger(idx) ? current[idx] : undefined;
      }
      if (typeof current === 'object') {
        return (current as Record<string, unknown>)[part];
      }
      return undefined;
    }, value);
}

function extractString(value: unknown, pointers: string[]): string | undefined {
  for (const pointer of pointers) {
    const candidate = jsonPointer(value, pointer);
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function parseJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function accountIdFromToken(token: string | undefined | null): string | undefined {
  if (!token) return undefined;
  const payload = parseJwtPayload(token);
  if (!payload) return undefined;

  const direct = payload['https://api.openai.com/auth.chatgpt_account_id'] ?? payload.chatgpt_account_id;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();

  const auth = payload['https://api.openai.com/auth'];
  if (auth && typeof auth === 'object') {
    const nested = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }

  return undefined;
}

function clientIdFromIdToken(idToken: string | undefined | null): string | undefined {
  if (!idToken) return undefined;
  const payload = parseJwtPayload(idToken);
  const aud = payload?.aud;
  if (typeof aud === 'string' && aud.trim()) return aud.trim();
  if (Array.isArray(aud)) {
    const first = aud.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
    return first?.trim();
  }
  return undefined;
}

function expiryFromAuth(auth: StoredCodexAuth): number | undefined {
  const raw = auth.expires_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 2_000_000_000_000 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }

  const accessExp = parseJwtPayload(auth.access_token)?.exp;
  if (typeof accessExp === 'number' && Number.isFinite(accessExp)) {
    return accessExp * 1000;
  }

  return undefined;
}

function authIsExpiredOrExpiringSoon(auth: StoredCodexAuth): boolean {
  const expiry = expiryFromAuth(auth);
  return expiry !== undefined && expiry <= Date.now() + TOKEN_REFRESH_WINDOW_MS;
}

function codexAuthCandidates(): string[] {
  const candidates = [
    dexterPath('auth', 'codex_oauth.json'),
    join(homedir(), '.codex', 'auth.json'),
  ];

  if (process.env.CODEX_HOME) {
    candidates.unshift(join(process.env.CODEX_HOME, 'auth.json'));
  }

  return [...new Set(candidates)];
}

function importCodexCliAuth(raw: unknown, source: string): StoredCodexAuth | null {
  const accessToken = extractString(raw, [
    '/access_token',
    '/accessToken',
    '/token',
    '/token/access_token',
    '/tokens/access_token',
    '/credentials/access_token',
  ]);
  if (!accessToken) return null;

  const refreshToken = extractString(raw, [
    '/refresh_token',
    '/refreshToken',
    '/token/refresh_token',
    '/tokens/refresh_token',
    '/credentials/refresh_token',
  ]);
  const idToken = extractString(raw, ['/id_token', '/idToken', '/token/id_token', '/tokens/id_token']);
  const accountId = extractString(raw, [
    '/account_id',
    '/token/account_id',
    '/tokens/account_id',
    '/credentials/account_id',
  ]) ?? accountIdFromToken(accessToken) ?? accountIdFromToken(idToken);

  return {
    openai_api_key: extractString(raw, ['/OPENAI_API_KEY', '/openai_api_key']),
    chatgpt_account_id: accountId,
    access_token: accessToken,
    refresh_token: refreshToken,
    id_token: idToken,
    token_type: 'Bearer',
    scope: extractString(raw, ['/scope', '/token/scope', '/tokens/scope']) ?? '',
    client_id: clientIdFromIdToken(idToken),
    expires_at: extractString(raw, ['/expires_at', '/expiresAt', '/token/expires_at', '/tokens/expires_at']),
    source,
  };
}

function loadStoredCodexAuth(): StoredCodexAuth | null {
  for (const path of codexAuthCandidates()) {
    const raw = readJsonFile(path);
    if (!raw) continue;
    const auth = importCodexCliAuth(raw, path);
    if (auth) return auth;
  }
  return null;
}

function oauthTokenUrls(): string[] {
  const configured = process.env.OPENAI_OAUTH_TOKEN_URL?.trim();
  if (configured) return [configured];
  return [DEFAULT_TOKEN_URL, FALLBACK_TOKEN_URL];
}

function authClientId(auth: StoredCodexAuth): string {
  return (
    auth.client_id?.trim() ||
    clientIdFromIdToken(auth.id_token) ||
    cleanConfiguredSecret(process.env.OPENAI_OAUTH_CLIENT_ID) ||
    DEFAULT_CLIENT_ID
  );
}

async function refreshAuth(auth: StoredCodexAuth, signal?: AbortSignal): Promise<boolean> {
  const refreshToken = auth.refresh_token?.trim();
  if (!refreshToken) return false;

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: authClientId(auth),
  });

  for (const tokenUrl of oauthTokenUrls()) {
    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: params,
        signal,
      });
      if (!response.ok) continue;
      const token = (await response.json()) as TokenResponse;
      if (!token.access_token) continue;

      auth.access_token = token.access_token;
      auth.refresh_token = token.refresh_token ?? auth.refresh_token;
      auth.id_token = token.id_token ?? auth.id_token;
      auth.token_type = token.token_type || auth.token_type || 'Bearer';
      auth.scope = token.scope || auth.scope || '';
      auth.chatgpt_account_id =
        accountIdFromToken(auth.access_token) ?? auth.chatgpt_account_id ?? accountIdFromToken(auth.id_token);
      auth.client_id = clientIdFromIdToken(auth.id_token) ?? auth.client_id ?? authClientId(auth);
      auth.expires_at = token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : auth.expires_at;
      auth.source = 'refresh_token';
      return true;
    } catch {
      continue;
    }
  }

  return false;
}

async function resolveCodexAuth(signal?: AbortSignal): Promise<ResolvedCodexAuth> {
  const envToken = cleanConfiguredSecret(process.env.OPENAI_CODEX_ACCESS_TOKEN);
  if (envToken) {
    const envAccountId = cleanConfiguredSecret(process.env.OPENAI_CODEX_ACCOUNT_ID) || accountIdFromToken(envToken);
    if (!envAccountId) {
      throw new Error('OPENAI_CODEX_ACCESS_TOKEN is missing chatgpt_account_id. Set OPENAI_CODEX_ACCOUNT_ID or re-run Codex login.');
    }
    return { accessToken: envToken, accountId: envAccountId };
  }

  const auth = cachedAuth ?? loadStoredCodexAuth();
  if (!auth) {
    throw new Error('Codex OAuth auth not found. Run Codex login first so ~/.codex/auth.json exists, or set OPENAI_CODEX_ACCESS_TOKEN and OPENAI_CODEX_ACCOUNT_ID.');
  }

  if (!auth.access_token.trim() || authIsExpiredOrExpiringSoon(auth)) {
    await refreshAuth(auth, signal);
  }

  if (!auth.access_token.trim()) {
    throw new Error('Codex OAuth access token is empty. Re-run Codex login.');
  }
  if (authIsExpiredOrExpiringSoon(auth)) {
    throw new Error('Codex OAuth access token is expired and refresh failed. Re-run Codex login.');
  }

  const accountId = auth.chatgpt_account_id?.trim() || accountIdFromToken(auth.access_token) || accountIdFromToken(auth.id_token);
  if (!accountId) {
    throw new Error('Codex OAuth token is missing organization context (chatgpt_account_id). Re-run Codex login.');
  }

  cachedAuth = auth;
  process.env.OPENAI_CODEX_ACCESS_TOKEN = auth.access_token;
  process.env.OPENAI_CODEX_ACCOUNT_ID = accountId;
  return { accessToken: auth.access_token, accountId };
}

function textFromContent(content: BaseMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === 'string') return obj.text;
        if (typeof obj.content === 'string') return obj.content;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function buildInstructions(messages: BaseMessage[]): string {
  const systemParts = messages
    .filter((message) => message instanceof SystemMessage || message._getType() === 'system')
    .map((message) => textFromContent(message.content).trim())
    .filter(Boolean);
  return systemParts.join('\n\n') || 'You are a helpful assistant.';
}

function buildInputItems(messages: BaseMessage[]): unknown[] {
  const input: unknown[] = [];
  const seenCallIds = new Set<string>();

  for (const message of messages) {
    if (message instanceof SystemMessage || message._getType() === 'system') continue;

    if (message instanceof HumanMessage || message._getType() === 'human') {
      const text = textFromContent(message.content).trim();
      if (text) {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
        });
      }
      continue;
    }

    if (message instanceof AIMessage || message._getType() === 'ai') {
      const ai = message as AIMessage;
      const text = textFromContent(ai.content).trim();
      if (text) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
        });
      }

      for (const call of ai.tool_calls ?? []) {
        const callId = call.id || `call_${Math.random().toString(36).slice(2)}`;
        seenCallIds.add(callId);
        input.push({
          type: 'function_call',
          call_id: callId,
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        });
      }
      continue;
    }

    if (message instanceof ToolMessage || message._getType() === 'tool') {
      const toolMessage = message as ToolMessage;
      const callId = toolMessage.tool_call_id;
      if (!callId || !seenCallIds.has(callId)) continue;
      input.push({
        type: 'function_call_output',
        call_id: callId,
        output: textFromContent(toolMessage.content),
      });
    }
  }

  if (input.length === 0) {
    input.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Continue.' }],
    });
  }

  return input;
}

function zodToJsonSchema(schema: z.ZodType<unknown>): unknown {
  const maybeZod = z as unknown as {
    toJSONSchema?: (schema: z.ZodType<unknown>, params?: Record<string, unknown>) => unknown;
  };
  return maybeZod.toJSONSchema?.(schema, { target: 'draft-7' }) ?? { type: 'object' };
}

function stripSchemaMeta(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripSchemaMeta);
  if (!schema || typeof schema !== 'object') return schema;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === '$schema') continue;
    out[key] = stripSchemaMeta(value);
  }
  return out;
}

function toolSchema(tool: StructuredToolInterface): unknown {
  const schema = 'schema' in tool ? tool.schema : undefined;
  if (!schema) return { type: 'object', properties: {} };
  return stripSchemaMeta(zodToJsonSchema(schema as z.ZodType<unknown>));
}

function buildTools(tools: StructuredToolInterface[] | undefined): unknown[] {
  return (tools ?? []).map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: toolSchema(tool),
  }));
}

function codexEndpointUrl(): string {
  const base = process.env.OPENAI_CODEX_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return base.endsWith('/responses') ? base : `${base.replace(/\/+$/, '')}/responses`;
}

function resolveReasoningEffort(
  model: string,
  explicit?: ReasoningEffortId | string,
): ReasoningEffortId {
  return (
    normalizeReasoningEffortForCodexModel(explicit, model) ??
    normalizeReasoningEffortForCodexModel(process.env.OPENAI_CODEX_REASONING_EFFORT, model) ??
    normalizeReasoningEffortForCodexModel(getSetting('reasoningEffort', DEFAULT_REASONING_EFFORT), model) ??
    DEFAULT_REASONING_EFFORT
  );
}

function usageFromResponse(response: Record<string, unknown> | undefined): TokenUsage | undefined {
  const usage = response?.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : inputTokens + outputTokens,
  };
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseCompletedResponse(
  response: Record<string, unknown> | undefined,
  fallbackText: string,
  fallbackToolCalls: ToolCall[],
): ParsedResponse {
  let text = '';
  const toolCalls: ToolCall[] = [];

  const output = response?.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const type = obj.type;
      if (type === 'message' && Array.isArray(obj.content)) {
        for (const part of obj.content) {
          if (!part || typeof part !== 'object') continue;
          const partObj = part as Record<string, unknown>;
          if ((partObj.type === 'output_text' || partObj.type === 'refusal') && typeof partObj.text === 'string') {
            text += partObj.text;
          } else if (partObj.type === 'refusal' && typeof partObj.refusal === 'string') {
            text += partObj.refusal;
          }
        }
      } else if (type === 'function_call') {
        const id = typeof obj.call_id === 'string' ? obj.call_id : typeof obj.id === 'string' ? obj.id : undefined;
        const name = typeof obj.name === 'string' ? obj.name : undefined;
        if (id && name) {
          toolCalls.push({
            id,
            name,
            args: parseToolArguments(obj.arguments),
          });
        }
      }
    }
  }

  return {
    text: text || fallbackText,
    toolCalls: toolCalls.length > 0 ? toolCalls : fallbackToolCalls,
    usage: usageFromResponse(response),
  };
}

function buildAIMessage(parsed: ParsedResponse): AIMessage {
  return new AIMessage({
    content: parsed.text,
    tool_calls: parsed.toolCalls,
    usage_metadata: parsed.usage
      ? {
          input_tokens: parsed.usage.inputTokens,
          output_tokens: parsed.usage.outputTokens,
          total_tokens: parsed.usage.totalTokens,
        }
      : undefined,
    response_metadata: parsed.usage
      ? {
          usage: {
            prompt_tokens: parsed.usage.inputTokens,
            completion_tokens: parsed.usage.outputTokens,
            total_tokens: parsed.usage.totalTokens,
          },
        }
      : undefined,
  });
}

function parseSseEvent(eventName: string, data: string, state: {
  text: string;
  toolMeta: Map<string, { callId: string; name: string }>;
  toolArgs: Map<string, string>;
  fallbackToolCalls: ToolCall[];
  completedResponse?: Record<string, unknown>;
}): void {
  if (!data || data === '[DONE]') return;

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return;
  }

  if (eventName === 'response.output_text.delta') {
    if (typeof json.delta === 'string') state.text += json.delta;
    return;
  }

  if (eventName === 'response.output_item.added') {
    const item = json.item;
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    if (obj.type !== 'function_call') return;
    const itemId = typeof obj.id === 'string' ? obj.id : undefined;
    const callId = typeof obj.call_id === 'string' ? obj.call_id : itemId;
    const name = typeof obj.name === 'string' ? obj.name : undefined;
    if (itemId && callId && name) state.toolMeta.set(itemId, { callId, name });
    return;
  }

  if (eventName === 'response.function_call_arguments.delta') {
    const itemId = typeof json.item_id === 'string' ? json.item_id : undefined;
    const delta = typeof json.delta === 'string' ? json.delta : '';
    if (itemId) state.toolArgs.set(itemId, `${state.toolArgs.get(itemId) ?? ''}${delta}`);
    return;
  }

  if (eventName === 'response.function_call_arguments.done') {
    const itemId = typeof json.item_id === 'string' ? json.item_id : undefined;
    const args = typeof json.arguments === 'string' ? json.arguments : '{}';
    if (itemId) state.toolArgs.set(itemId, args);
    return;
  }

  if (eventName === 'response.output_item.done') {
    const item = json.item;
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    if (obj.type !== 'function_call') return;
    const id = typeof obj.call_id === 'string' ? obj.call_id : typeof obj.id === 'string' ? obj.id : undefined;
    const name = typeof obj.name === 'string' ? obj.name : undefined;
    if (id && name) {
      state.fallbackToolCalls.push({
        id,
        name,
        args: parseToolArguments(obj.arguments),
      });
    }
    return;
  }

  if (eventName === 'response.completed') {
    const response = json.response;
    if (response && typeof response === 'object') {
      state.completedResponse = response as Record<string, unknown>;
    }
  }
}

async function parseEventStream(response: Response): Promise<ParsedResponse> {
  if (!response.body) throw new Error('Codex response body is empty');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = {
    text: '',
    toolMeta: new Map<string, { callId: string; name: string }>(),
    toolArgs: new Map<string, string>(),
    fallbackToolCalls: [] as ToolCall[],
    completedResponse: undefined as Record<string, unknown> | undefined,
  };

  let buffer = '';
  let currentEvent = '';
  let currentData = '';

  const flushEvent = () => {
    if (currentEvent) {
      parseSseEvent(currentEvent, currentData.trim(), state);
    }
    currentEvent = '';
    currentData = '';
  };

  const processCompleteLines = () => {
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = buffer.slice(0, newlineIndex);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      buffer = buffer.slice(newlineIndex + 1);

      if (line === '') {
        flushEvent();
      } else if (!line.startsWith(':')) {
        if (line.startsWith('event:')) {
          currentEvent = line.slice('event:'.length).trim();
        } else if (line.startsWith('data:')) {
          if (currentData) currentData += '\n';
          currentData += line.slice('data:'.length).trimStart();
        }
      }

      newlineIndex = buffer.indexOf('\n');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done });
    if (done) buffer += decoder.decode();
    processCompleteLines();
    if (done) break;
  }

  if (buffer.trim()) {
    if (buffer.startsWith('event:')) {
      currentEvent = buffer.slice('event:'.length).trim();
    } else if (buffer.startsWith('data:')) {
      if (currentData) currentData += '\n';
      currentData += buffer.slice('data:'.length).trimStart();
    }
    flushEvent();
  }

  let parsed = parseCompletedResponse(state.completedResponse, state.text, state.fallbackToolCalls);
  if (parsed.toolCalls.length === 0 && state.toolMeta.size > 0) {
    parsed = {
      ...parsed,
      toolCalls: [...state.toolMeta.entries()].map(([itemId, meta]) => ({
        id: meta.callId,
        name: meta.name,
        args: parseToolArguments(state.toolArgs.get(itemId)),
      })),
    };
  }
  return parsed;
}

async function callCodexResponses(options: CodexCallOptions): Promise<CodexMessageResult> {
  const auth = await resolveCodexAuth(options.signal);
  const tools = buildTools(options.tools);
  const model = stripOpenAICodexModelPrefix(options.model);
  const body: Record<string, unknown> = {
    model,
    stream: true,
    store: false,
    reasoning: { effort: resolveReasoningEffort(model, options.reasoningEffort) },
    instructions: buildInstructions(options.messages),
    input: buildInputItems(options.messages),
  };

  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const response = await fetch(codexEndpointUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${auth.accessToken}`,
      'openai-beta': 'responses=experimental',
      originator: process.env.OPENAI_OAUTH_ORIGINATOR?.trim() || 'pi',
      'chatgpt-account-id': auth.accountId,
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`Codex OAuth API error ${response.status}: ${bodyText || response.statusText}`);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const raw = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const parsed = parseCompletedResponse(raw, '', []);
    return { message: buildAIMessage(parsed), usage: parsed.usage };
  }

  const parsed = await parseEventStream(response);
  return { message: buildAIMessage(parsed), usage: parsed.usage };
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const firstObj = candidate.indexOf('{');
    const lastObj = candidate.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      return JSON.parse(candidate.slice(firstObj, lastObj + 1)) as unknown;
    }
    const firstArr = candidate.indexOf('[');
    const lastArr = candidate.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(candidate.slice(firstArr, lastArr + 1)) as unknown;
    }
    throw new Error(`Codex OAuth response was not valid JSON: ${text.slice(0, 500)}`);
  }
}

export async function callCodexWithMessages(options: CodexCallOptions): Promise<CodexMessageResult> {
  return callCodexResponses(options);
}

export async function callCodexPrompt(
  prompt: string,
  options: {
    model: string;
    systemPrompt: string;
    outputSchema?: z.ZodType<unknown>;
    tools?: StructuredToolInterface[];
    reasoningEffort?: ReasoningEffortId | string;
    signal?: AbortSignal;
  },
): Promise<{ response: AIMessage | string | unknown; usage?: TokenUsage }> {
  const schema = options.outputSchema ? stripSchemaMeta(zodToJsonSchema(options.outputSchema)) : undefined;
  const systemPrompt = schema
    ? `${options.systemPrompt}\n\nReturn only JSON that matches this JSON Schema:\n${JSON.stringify(schema)}`
    : options.systemPrompt;

  const { message, usage } = await callCodexResponses({
    model: options.model,
    messages: [new SystemMessage(systemPrompt), new HumanMessage(prompt)],
    tools: options.outputSchema ? undefined : options.tools,
    reasoningEffort: options.reasoningEffort,
    signal: options.signal,
  });

  if (options.outputSchema) {
    return { response: options.outputSchema.parse(extractJson(String(message.content))), usage };
  }
  if (options.tools && options.tools.length > 0) {
    return { response: message, usage };
  }
  return { response: String(message.content), usage };
}
