import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { limitedJson, limitedResponseText, postModelProbeOverHttp, type ProviderModelProbeFetch } from './channel-catalog-upstream';
import { iso } from './credentials';
import { int, platformActor, type ManagementOptions } from './management';
import { decryptProviderSecret } from './provider-secret';
import { boundPage, conflict, digest, replay, requirePlatformAdmin, routeId, strictObject } from './routing-http';
import { salesCostMilli, type RoutingSalesRates, type RoutingTokenUsage } from './routing-money';
import type { Store, Transaction } from './store';

const quotaPath = '/v1/platform/model-test-quotas';
const testPath = '/v1/platform/probe-jobs/:job_id/model-tests';
const timeoutMs = 15_000;
const adaptiveTimeoutMs = 30_000;
const interruptionGraceMs = 5000;
const maxInput = 256;
const maxOutput = 16;
const agentMaxInput = 1024;
const agentMaxOutput = 256;
const adaptiveMaxOutput = 1536;
const maxImageOutput = 256;
const maxImageUsage = 65_536;
const maxReserve = 1_000;
const maxImageReserve = 10_000;
const prompt = 'Reply OK.';
const imagePrompt = 'Read the six characters in the image. Reply with only those characters.';
const imageAnswer = 'X7D4Q9';
// Monochrome PNG containing imageAnswer, with no text metadata.
const fixturePng = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAAA4AQAAAACDZsreAAABIklEQVR42u2TPU7DMBiGH7sePADyARDkCBlhoI0EB+EIjEzFQpXaY3AMNsLPAThCYGJMNlcyNkMS5IR2QOpYS16+R+/3+v1si8jmJdmDHYHF+lwcClAo7jsSY4zxub7lgFmYeEJbia2ivZR38MyxSavsZhmYEnDOn5UJMAKMcNCox6vUoxbRH8+W7vLD5+E08dASMryzUlbjHB4KqEY5lIICmj8Bpcb1lfl4JBY+Ab1IQXDUgOr2QCGAEpAyBd5TAStA+IFiioS35sJCyBLgHmgndNKVe68aFN1YB62EwRJ1fL3zxVeRgAqreTFg9Dqzg+RPQAZaWJG2KsFACUpy1OUafTVT//dd/Q55YkekTzhWfF9vaVVsM89zNh93/513CX4ABKZmOtk6UlAAAAAASUVORK5CYII=';
const imageUrl = 'data:image/png;base64,' + fixturePng;
const noThinking = 'chat_template_no_thinking';
type Reader = Pick<Transaction, 'get' | 'all'>;
type Status = 'running' | 'succeeded' | 'failed' | 'pending_reconciliation';
type TestMode = 'default' | typeof noThinking;
type InputKind = 'text' | 'image';
export const probeProtocols = ['openai_chat', 'openai_responses', 'anthropic', 'gemini'] as const;
type ProbeProtocol = typeof probeProtocols[number];
export type ProbeAuth = 'bearer' | 'x_api_key';
type ProbeProfile = 'text' | 'agent';
const agentProbeProtocols = probeProtocols.filter(protocol => protocol !== 'gemini');
const toolName = 'onex_probe_ping';
const toolPrompt = 'Call onex_probe_ping exactly once.';
const toolSchema = { type: 'object', properties: {}, additionalProperties: false };
const adaptivePrompt = 'From the integers 1 through 199, select those divisible by exactly two of 4, 7, and 9. Remove the smallest '
  + 'and largest selected integers, then sum the rest. Call onex_probe_ping exactly once with that sum as the integer answer. Do not print it separately.';
const adaptiveAnswer = 1478;
const adaptiveToolSchema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false };
type Quota = { user_id: string; name: string; revision: number; limit_milli: number; reserved_milli: number; spent_milli: number };
type Scope = { discovery_id: string; catalog_item_id: string; raw_model: string; provider_id: string; provider_revision: number;
  account_id: string; endpoint_id: string; endpoint_revision: number };
type Target = Scope & { protocol: ProbeProtocol; auth: ProbeAuth;
  base_url: string; credential_scope: string; proxy: string | null; secret_ciphertext: Uint8Array };
type Tariff = RoutingSalesRates & { source_reference: string; source: 'manual' | 'legacy_rate'; effective_from?: string; model_id?: string };
type Job = Scope & { id: string; actor_id: string; period: string; request_key: string; fingerprint: string; status: Status; test_mode: TestMode; input_kind: InputKind; probe_adaptive_thinking: 0 | 1;
  probe_auth: ProbeAuth | null;
  created_at: string; completed_at: string | null; reason_code: string | null; reserved_milli: number; charged_milli: number | null;
  usage_json: string | null; tariff_json: string; reconciliation_json: string | null };
type Outcome = { status: Exclude<Status, 'running'>; reason_code: string | null; charged_milli: number | null; usage: RoutingTokenUsage | null };

const periodAt = (at: number) => iso(at + 8 * 3_600_000).slice(0, 7);
const quotaColumns = 'a.user_id,u.name,coalesce(q.revision,0) revision,coalesce(q.limit_milli,0) limit_milli,coalesce(q.reserved_milli,0) reserved_milli,coalesce(q.spent_milli,0) spent_milli';
const quotaJoin = `FROM platform_admins a JOIN platform_users u ON u.id=a.user_id
  LEFT JOIN platform_model_test_quotas q ON q.user_id=a.user_id AND q.period=?`;
const quotaView = (row: Quota, period: string) =>
  ({ ...row, period, available_milli: row.limit_milli - row.reserved_milli - row.spent_milli, actions: ['read', 'allocate'] });

function audit(db: Transaction, actor: string, action: string, target: string, detail: object, at: number) {
  db.run('INSERT INTO platform_audit(id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    [`aud_${ulid()}`, actor, action, target, JSON.stringify(detail), iso(at)]);
}

function canReconcile(row: Job, at: number) {
  const limit = row.probe_adaptive_thinking ? adaptiveTimeoutMs : timeoutMs;
  return row.status === 'pending_reconciliation' || row.status === 'running' && Date.parse(row.created_at) + limit + interruptionGraceMs < at;
}

function jobView(row: Job, at: number) {
  const { request_key, fingerprint, usage_json, tariff_json, reconciliation_json, ...view } = row;
  const interrupted = row.status === 'running' && canReconcile(row, at);
  return { ...view, status: interrupted ? 'pending_reconciliation' : row.status,
    reason_code: interrupted ? 'completion_unknown' : row.reason_code, usage: usage_json ? JSON.parse(usage_json) : null,
    probe_adaptive_thinking: Boolean(row.probe_adaptive_thinking), tariff: JSON.parse(tariff_json), reconciliation: reconciliation_json ? JSON.parse(reconciliation_json) : null,
    actions: canReconcile(row, at) ? ['read', 'reconcile'] : ['read'] };
}

export function latestModelTest(db: Reader, catalogue: string, endpointRevision: number, at: number) {
  const job = db.get<Job>(`SELECT * FROM platform_model_tests WHERE catalog_item_id=? AND endpoint_revision=?
    ORDER BY created_at DESC,rowid DESC LIMIT 1`, [catalogue, endpointRevision]);
  return job ? jobView(job, at) : null;
}

const routeDenials = ['model_or_protocol_unavailable', 'credential_rejected', 'permission_denied'];

/** Results are scoped to the tested model, credential, endpoint revision, protocol and authentication header. */
export function latestProtocolProbes(db: Reader, providerId: string, rawModel: string, requiredAuth?: ProbeAuth) {
  const probes = db.all<{ protocol: ProbeProtocol; auth: ProbeAuth; configured_auth: ProbeAuth; profile: 'agent' | null;
    adaptive: 0 | 1; status: Status; reason_code: string | null }>(`WITH scoped AS (
    SELECT t.probe_protocol protocol,t.probe_profile profile,t.probe_adaptive_thinking adaptive,t.status,t.reason_code,
      t.probe_auth,coalesce(p.auth,CASE p.protocol WHEN 'anthropic' THEN 'x_api_key' ELSE 'bearer' END) configured_auth,t.created_at,t.rowid
    FROM platform_model_tests t JOIN providers p ON p.id=t.provider_id AND p.revision=t.provider_revision AND p.status='active'
    JOIN provider_channel_defaults d ON d.provider_id=p.id AND d.account_id=t.account_id AND d.endpoint_id=t.endpoint_id
    JOIN provider_accounts a ON a.provider_id=p.id AND a.account_id=d.account_id AND a.status='active'
    JOIN provider_endpoints e ON e.endpoint_id=d.endpoint_id AND e.current_revision=t.endpoint_revision AND e.status='active'
    JOIN provider_account_endpoints l ON l.provider_id=p.id AND l.account_id=a.account_id AND l.endpoint_id=e.endpoint_id AND l.state='enabled'
    WHERE t.provider_id=? AND t.raw_model=? AND t.probe_protocol IS NOT NULL
      AND (t.status='succeeded' OR (t.status='failed' AND (t.probe_profile='agent' OR t.reason_code IN (?,?,?))))
  ), ranked AS (
    SELECT *,coalesce(probe_auth,configured_auth) auth,row_number() OVER (
      PARTITION BY protocol,coalesce(probe_auth,configured_auth),profile,adaptive,coalesce(reason_code IN (?,?,?),0)
      ORDER BY created_at DESC,rowid DESC) rank
    FROM scoped
  ) SELECT protocol,auth,configured_auth,profile,adaptive,status,reason_code FROM ranked
    WHERE rank=1 AND (? IS NULL OR auth=?) ORDER BY created_at DESC,rowid DESC`,
  [providerId, rawModel, ...routeDenials, ...routeDenials, requiredAuth ?? null, requiredAuth ?? null]);
  type Evidence = { protocol: ProbeProtocol; auth: ProbeAuth; configuredAuth: ProbeAuth; status?: 'succeeded' | 'failed';
    agentVerified: boolean; reasoningVerified: boolean; blocked: boolean };
  const byAuth = new Map<string, Evidence>();
  for (const { protocol, auth, configured_auth, profile, adaptive, status, reason_code } of probes) {
    const key = `${protocol}/${auth}`;
    const row = byAuth.get(key) ?? { protocol, auth, configuredAuth: configured_auth, agentVerified: false, reasoningVerified: false, blocked: false };
    byAuth.set(key, row);
    if (row.blocked) continue;
    if (status === 'failed' && routeDenials.includes(reason_code ?? '')) {
      row.status ??= 'failed';
      row.blocked = true;
    } else if (status === 'succeeded') {
      row.status = 'succeeded';
      row.agentVerified ||= profile === 'agent';
      row.reasoningVerified ||= adaptive === 1;
    }
  }
  const usable = [...byAuth.values()].filter(row => row.status !== undefined);
  const score = (row: Evidence) => Number(row.status === 'succeeded') * 8
    + Number(row.reasoningVerified) * 4 + Number(row.agentVerified) * 2 + Number(row.auth === row.configuredAuth);
  const preferred = new Map<ProbeProtocol, Evidence>();
  for (const row of usable) {
    const previous = preferred.get(row.protocol);
    if (!previous || score(row) > score(previous)) preferred.set(row.protocol, row);
  }
  return [...preferred.values()].sort((a, b) => a.protocol.localeCompare(b.protocol)).map(({ protocol, auth, status, agentVerified, reasoningVerified }) =>
    ({ protocol, auth, status, agentVerified, reasoningVerified }));
}

function currentTarget(db: Reader, discovery: string, catalogue: string): Target {
  const row = db.get<Target>(`SELECT j.id discovery_id,c.catalog_item_id,c.raw_model,j.provider_id,j.provider_revision,
    j.account_id,j.endpoint_id,j.endpoint_revision,p.protocol,p.base_url,p.proxy,p.secret_ciphertext,
    coalesce(p.auth,CASE p.protocol WHEN 'anthropic' THEN 'x_api_key' ELSE 'bearer' END) auth,s.credential_scope
    FROM provider_channel_discoveries d
    JOIN provider_channel_catalog c ON c.catalog_item_id=d.catalog_item_id
    JOIN provider_channel_jobs j ON j.id=d.discovery_id
    JOIN providers p ON p.id=j.provider_id AND p.revision=j.provider_revision AND p.status='active'
    JOIN provider_channel_defaults s ON s.provider_id=p.id AND s.account_id=j.account_id AND s.endpoint_id=j.endpoint_id
    JOIN provider_accounts a ON a.account_id=j.account_id AND a.provider_id=j.provider_id AND a.status='active'
    JOIN provider_endpoints e ON e.endpoint_id=j.endpoint_id AND e.current_revision=j.endpoint_revision AND e.status='active'
    JOIN provider_account_endpoints b ON b.endpoint_id=e.endpoint_id AND b.account_id=a.account_id AND b.state='enabled'
    WHERE j.id=? AND c.catalog_item_id=? AND j.kind='discovery' AND j.status IN ('succeeded','partial')
    AND j.id=(SELECT x.id FROM provider_channel_jobs x WHERE x.provider_id=j.provider_id
      AND x.provider_revision=j.provider_revision AND x.kind='discovery' AND x.endpoint_id=j.endpoint_id
      AND x.endpoint_revision=j.endpoint_revision AND x.status IN ('succeeded','partial')
      ORDER BY (x.status='succeeded') DESC,x.observed_at DESC,x.rowid DESC LIMIT 1)`, [discovery, catalogue]);
  if (!row) throw conflict('model_test_requires_current_catalogue');
  const url = URL.parse(row.base_url);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw conflict('destination_denied');
  }
  if (row.proxy && row.proxy !== 'none') throw conflict('unsupported_proxy');
  if (row.credential_scope !== JSON.stringify([url.origin, row.protocol, row.auth])) throw conflict('credential_scope_changed');
  return row;
}

function parseTariff(value: unknown): Tariff | null {
  if (value === undefined) return null;
  const row = strictObject(value, 'test_tariff', ['input_milli_per_mtok', 'output_milli_per_mtok', 'source_reference']);
  const input = int(row.input_milli_per_mtok, 'test_tariff.input_milli_per_mtok', 0, Number.MAX_SAFE_INTEGER);
  const output = int(row.output_milli_per_mtok, 'test_tariff.output_milli_per_mtok', 0, Number.MAX_SAFE_INTEGER);
  return { source: 'manual', source_reference: field(row.source_reference, 'test_tariff.source_reference', 250).trim(),
    input_milli_per_mtok: input, output_milli_per_mtok: output, cache_read_milli_per_mtok: input, cache_write_milli_per_mtok: input };
}

function existingTariff(db: Reader, target: Target, at: number): Tariff | null {
  const active = db.get<RoutingSalesRates & { model_id: string; effective_from: string }>(`SELECT r.model_id,r.effective_from,r.input_milli_per_mtok,
    r.output_milli_per_mtok,r.cache_read_milli_per_mtok,r.cache_write_milli_per_mtok FROM rates r JOIN models m ON m.id=r.model_id
    WHERE m.provider_id=? AND m.upstream_name=? AND m.status='active' AND r.effective_from<=?
    AND (SELECT count(*) FROM models WHERE provider_id=? AND upstream_name=? AND status='active')=1
    ORDER BY r.effective_from DESC LIMIT 1`, [target.provider_id, target.raw_model, iso(at), target.provider_id, target.raw_model]);
  return active ? { ...active, source: 'legacy_rate', source_reference: active.model_id } : null;
}

function outputLimit(profile: ProbeProfile, adaptive: boolean) {
  return adaptive ? adaptiveMaxOutput : profile === 'agent' ? agentMaxOutput : maxOutput;
}

function reserveFor(tariff: Tariff, inputKind: InputKind, profile: ProbeProfile, adaptive: boolean) {
  const inputRate = Math.max(tariff.input_milli_per_mtok, tariff.cache_read_milli_per_mtok, tariff.cache_write_milli_per_mtok);
  const image = inputKind === 'image';
  // A shared metering budget has to cover any mix of input, output and cache usage.
  const amount = Math.max(1, salesCostMilli({
    input_tokens: image ? maxImageUsage : profile === 'agent' ? agentMaxInput : maxInput,
    output_tokens: image ? 0 : outputLimit(profile, adaptive),
    cache_read_tokens: 0, cache_write_tokens: 0,
  }, { ...tariff, input_milli_per_mtok: image ? Math.max(inputRate, tariff.output_milli_per_mtok) : inputRate }));
  if (amount > (image ? maxImageReserve : maxReserve)) throw conflict('model_test_cost_limit_exceeded');
  return amount;
}

function requestFor(target: Target, secret: string, mode: TestMode, inputKind: InputKind, profile: ProbeProfile, adaptive: boolean) {
  const url = new URL(target.base_url);
  const base = url.pathname.replace(/\/+$/, '').replace(/\/v1(?:beta)?$/, '');
  const headers = new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' });
  headers.set(target.auth === 'bearer' ? 'Authorization' : 'x-api-key', target.auth === 'bearer' ? 'Bearer ' + secret : secret);
  if (target.protocol === 'gemini') {
    headers.delete('Authorization'); headers.delete('x-api-key'); headers.set('x-goog-api-key', secret);
    const name = target.raw_model.replace(/^models\//, '');
    url.pathname = base + '/v1beta/models/' + encodeURIComponent(name) + ':generateContent';
    return { url, headers, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxOutput } }) };
  }
  const testImage = inputKind === 'image';
  const agent = profile === 'agent';
  if (agent) headers.set('Accept', 'text/event-stream');
  const maxTokens = testImage ? maxImageOutput : outputLimit(profile, adaptive);
  const promptText = adaptive ? adaptivePrompt : agent ? toolPrompt : prompt;
  const tool = { name: toolName, description: 'OneX test tool', parameters: toolSchema };
  const chatContent = testImage ? [{ type: 'text', text: imagePrompt }, { type: 'image_url', image_url: { url: imageUrl } }] : promptText;
  const common = { model: target.raw_model, stream: agent };
  if (target.protocol === 'anthropic') {
    url.pathname = base + '/v1/messages';
    headers.set('anthropic-version', '2023-06-01');
    const content = testImage ? [{ type: 'text', text: imagePrompt },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: fixturePng } }] : promptText;
    return { url, headers, body: JSON.stringify({ ...common, messages: [{ role: 'user', content }], max_tokens: maxTokens,
      ...(agent && { tools: [{ name: toolName, description: tool.description, input_schema: adaptive ? adaptiveToolSchema : { type: 'object' } }],
        tool_choice: { type: 'auto' } }),
      ...(adaptive && { thinking: { type: 'adaptive', display: 'omitted' }, output_config: { effort: 'medium' } }) }) };
  }
  if (target.protocol === 'openai_responses') {
    url.pathname = base + '/v1/responses';
    const input = testImage ? [{ role: 'user', content: [{ type: 'input_text', text: imagePrompt },
      { type: 'input_image', image_url: imageUrl, detail: 'low' }] }] : promptText;
    return { url, headers, body: JSON.stringify({ ...common, input, store: false, max_output_tokens: maxTokens,
      ...(agent && { tools: [{ type: 'function', ...tool, strict: true }],
        tool_choice: { type: 'function', name: toolName }, parallel_tool_calls: false }) }) };
  }
  url.pathname = base + '/v1/chat/completions';
  const body = { ...common, messages: [{ role: 'user', content: chatContent }], max_tokens: maxTokens, n: 1,
    ...(agent && { stream_options: { include_usage: true }, tools: [{ type: 'function', function: tool }],
      tool_choice: { type: 'function', function: { name: toolName } }, parallel_tool_calls: false }),
    ...(mode === noThinking && { chat_template_kwargs: { enable_thinking: false } }) };
  return { url, headers, body: JSON.stringify(body) };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function measured(body: Record<string, unknown>, protocol: Target['protocol']): RoutingTokenUsage | null {
  const usage = object(body.usage);
  if (protocol === 'gemini') {
    const m = object(body.usageMetadata);
    const counts = [m.promptTokenCount, m.candidatesTokenCount, m.cachedContentTokenCount ?? 0, m.thoughtsTokenCount ?? 0];
    if (!counts.every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return null;
    const [input, output, cached, thoughts] = counts as [number, number, number, number];
    if (cached > input) return null;
    return { input_tokens: input - cached, output_tokens: output + thoughts, cache_read_tokens: cached, cache_write_tokens: 0 };
  }
  const chat = protocol === 'openai_chat';
  const anthropic = protocol === 'anthropic';
  let input = usage[chat ? 'prompt_tokens' : 'input_tokens'];
  const output = usage[chat ? 'completion_tokens' : 'output_tokens'];
  const cached = anthropic ? usage.cache_read_input_tokens ?? 0
    : object(usage[chat ? 'prompt_tokens_details' : 'input_tokens_details']).cached_tokens ?? 0;
  const written = anthropic ? usage.cache_creation_input_tokens ?? 0 : 0;
  function valid(count: unknown): count is number {
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  }
  if (!valid(input) || !valid(output) || !valid(cached) || !valid(written)) return null;
  if (!anthropic) {
    if (cached > input) return null;
    input -= cached;
  }
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cached, cache_write_tokens: written };
}

function returnedText(body: Record<string, unknown>, protocol: Target['protocol']) {
  const asText = (value: unknown) => typeof value === 'string' ? value : '';
  if (protocol === 'openai_chat') {
    return Array.isArray(body.choices) ? body.choices.map(choice => asText(object(object(choice).message).content)).join('') : '';
  }
  if (protocol === 'gemini') return (Array.isArray(body.candidates) ? body.candidates : []).flatMap(candidate => {
    const parts = object(object(candidate).content).parts; return Array.isArray(parts) ? parts : [];
  }).filter(part => !object(part).thought).map(part => asText(object(part).text)).join('');
  const textPart = (value: unknown, kind: string) => Array.isArray(value) ?
    value.map(object).filter(part => part.type === kind).map(part => asText(part.text)).join('') : '';
  if (protocol === 'anthropic') return textPart(body.content, 'text');
  return Array.isArray(body.output) ? body.output.map(object).filter(row => row.type === 'message')
    .map(row => textPart(row.content, 'output_text')).join('') : '';
}

function agentStream(text: string, protocol: ProbeProtocol, expectedModel: string, adaptive: boolean) {
  const calls = new Map<number, { name: string; args: string; initialInput?: object }>();
  let usage: Record<string, unknown> = {};
  let model: string | undefined;
  let done = false;
  let toolFinish = false;
  let terminalUsage = false;
  const thinkingBlocks = new Map<number, boolean>();
  let thinking = false;
  const record = (index: unknown, name: unknown, args: unknown, initialInput?: object) => {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return;
    const previous = calls.get(index) ?? { name: '', args: '', initialInput };
    if (typeof name === 'string') previous.name += name;
    if (typeof args === 'string') previous.args += args;
    calls.set(index, previous);
  };
  const saveModel = (name: unknown) => {
    if (typeof name === 'string' && (model === undefined || model === expectedModel)) model = name;
  };
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || done) continue;
    if (data === '[DONE]' && protocol === 'openai_chat') { done = true; continue; }
    let event: Record<string, unknown>;
    try { event = object(JSON.parse(data)); } catch { throw new Error('schema_mismatch'); }
    if (event.error != null || ['error', 'response.failed', 'response.incomplete'].includes(String(event.type))) break;
    if (protocol === 'openai_responses' && event.type === 'response.completed') {
      const response = object(event.response);
      if (response.status !== 'completed') break;
      saveModel(response.model);
      usage = object(response.usage);
      terminalUsage = true;
      const output = Array.isArray(response.output) ? response.output.map(object) : [];
      output.filter(item => item.type === 'function_call').forEach((item, index) => record(index, item.name, item.arguments));
      toolFinish = true;
      done = true;
    } else if (protocol === 'anthropic') {
      if (event.type === 'message_start') {
        const message = object(event.message);
        saveModel(message.model);
        usage = object(message.usage);
      } else if (event.type === 'content_block_start') {
        const tool = object(event.content_block);
        if (tool.type === 'tool_use') record(event.index, tool.name, undefined, object(tool.input));
        if (tool.type === 'thinking' && typeof event.index === 'number') thinkingBlocks.set(event.index, false);
      } else if (event.type === 'content_block_delta' && typeof event.index === 'number') {
        const delta = object(event.delta);
        // New Claude models can omit all thinking text while still returning the native signature.
        if (thinkingBlocks.has(event.index) && delta.type === 'signature_delta'
          && typeof delta.signature === 'string' && delta.signature.trim()) thinkingBlocks.set(event.index, true);
        if (calls.has(event.index)) record(event.index, undefined, delta.partial_json);
      } else if (event.type === 'content_block_stop' && typeof event.index === 'number') {
        thinking ||= thinkingBlocks.get(event.index) === true;
        thinkingBlocks.delete(event.index);
      } else if (event.type === 'message_delta') {
        for (const [key, value] of Object.entries(object(event.usage))) {
          if (value !== 0 || usage[key] === undefined) usage[key] = value;
        }
        toolFinish = object(event.delta).stop_reason === 'tool_use';
        terminalUsage = Number.isSafeInteger(object(event.usage).output_tokens);
      } else if (event.type === 'message_stop') done = true;
    } else if (protocol === 'openai_chat') {
      saveModel(event.model);
      const choice = Array.isArray(event.choices) ? object(event.choices[0]) : {};
      const callParts = object(choice.delta).tool_calls;
      if (Array.isArray(callParts)) for (const part of callParts.map(object)) {
        const tool = object(part.function);
        record(part.index, tool.name, tool.arguments);
      }
      toolFinish ||= choice.finish_reason === 'tool_calls';
      if (toolFinish && event.usage != null) {
        usage = object(event.usage);
        terminalUsage = true;
      }
    }
  }
  const call = calls.values().next().value;
  let verified = false;
  if (calls.size === 1 && call?.name === toolName && toolFinish) {
    try {
      const args = call.args ? JSON.parse(call.args) : call.initialInput;
      verified = args !== null && typeof args === 'object' && !Array.isArray(args)
        && (adaptive ? Object.keys(args).length === 1 && args.answer === adaptiveAnswer
          : protocol === 'anthropic' || Object.keys(args).length === 0);
    } catch { /* Incomplete or invalid tool arguments. */ }
  }
  return { data: { model, usage: done && terminalUsage ? usage : null }, verified, thinking };
}

function pending(reason_code: string, usage: RoutingTokenUsage | null = null): Outcome {
  return { status: 'pending_reconciliation', reason_code, charged_milli: null, usage };
}

async function execute(target: Target, tariff: Tariff, mode: TestMode, inputKind: InputKind, profile: ProbeProfile, adaptive: boolean, masterKey: Uint8Array, reserved: number,
  send: ProviderModelProbeFetch): Promise<Outcome> {
  const failed = (reason_code: string): Outcome => ({ status: 'failed', reason_code, charged_milli: 0, usage: null });
  let secret: Buffer;
  try { secret = decryptProviderSecret(masterKey, target.provider_id, target.secret_ciphertext); }
  catch { return failed('missing_credential'); }
  try {
    const apiKey = secret.toString().trim();
    if (!/^[\x21-\x7e]+$/.test(apiKey)) return failed('missing_credential');
    const { url, headers, body } = requestFor(target, apiKey, mode, inputKind, profile, adaptive);
    const signal = AbortSignal.timeout(adaptive ? adaptiveTimeoutMs : timeoutMs);
    const response = await send(url, headers, signal, body);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const known: Record<number, string> = { 401: 'credential_rejected', 403: 'permission_denied',
        404: 'model_or_protocol_unavailable', 405: 'model_or_protocol_unavailable', 422: 'request_rejected', 429: 'upstream_rate_limited' };
      const reason = known[response.status];
      return reason ? failed(reason) : pending('upstream_outcome_unknown');
    }
    const agent = profile === 'agent';
    if (agent && !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel().catch(() => {});
      return pending('usage_unavailable');
    }
    const stream = agent ? agentStream(await limitedResponseText(response, 64 * 1024), target.protocol, target.raw_model, adaptive) : null;
    const data = stream ? stream.data : await limitedJson(response, 64 * 1024);
    const usage = measured(data, target.protocol);
    if (!usage) return pending('usage_unavailable');
    const input = usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
    const exceedsLimit = inputKind === 'image' ? input + usage.output_tokens > maxImageUsage : input > (agent ? agentMaxInput : maxInput) || usage.output_tokens > outputLimit(profile, adaptive);
    if (!Number.isSafeInteger(input) || exceedsLimit) return pending('usage_outside_limit', usage);
    const cost = salesCostMilli(usage, tariff);
    if (cost > reserved) return pending('cost_outside_reservation', usage);
    if (typeof data.model === 'string' && data.model !== target.raw_model) {
      return { status: 'failed', reason_code: 'upstream_model_mismatch', charged_milli: cost, usage };
    }
    if (stream) {
      const reason = !stream.verified ? 'tool_call_unverified' : adaptive && !stream.thinking ? 'adaptive_thinking_unverified' : null;
      return { status: reason ? 'failed' : 'succeeded', reason_code: reason, charged_milli: cost, usage };
    }
    const text = returnedText(data, target.protocol).trim();
    const reason = !text ? 'no_text_returned' : inputKind === 'image' && text.toUpperCase() !== imageAnswer ? 'image_answer_unverified' : null;
    return { status: reason ? 'failed' : 'succeeded', reason_code: reason, charged_milli: cost, usage };
  } catch (error) {
    const reason = error instanceof Error && error.message;
    if (reason === 'destination_denied') return failed(reason);
    if (reason === 'probe_timeout' || error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return pending('upstream_timeout');
    }
    if (reason === 'schema_mismatch' || reason === 'response_limit') return pending('usage_unavailable');
    return pending('upstream_outcome_unknown');
  } finally { secret.fill(0); }
}

export function modelProbeRoutes(app: Hono, store: Store, opts: ManagementOptions & { providerModelProbeFetch?: ProviderModelProbeFetch }) {
  app.get(quotaPath, c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const period = periodAt(at);
    const q = c.req.query('q') ?? '';
    if (q.length > 200) invalid('q');
    const page = boundPage(c, opts.codeSecret, actor, { period, q });
    const where = 'WHERE instr(lower(u.name), lower(?))>0 OR instr(lower(a.user_id), lower(?))>0';
    const params = [period, q, q];
    const count = store.system.get<{ n: number }>(`SELECT count(*) n ${quotaJoin} ${where}`, params)!.n;
    const records = store.system.all<Quota>(`SELECT ${quotaColumns} ${quotaJoin} ${where} ORDER BY u.name,a.user_id LIMIT ? OFFSET ?`,
      [...params, page.limit, page.offset]).map(row => ({ ...quotaView(row, period), self: row.user_id === actor }));
    return c.json(page.page(records, count, ['read', 'allocate']));
  });

  app.get(quotaPath + '/:user_id/tests', c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const id = routeId(c.req.param('user_id'), 'user_id');
    const period = c.req.query('period') ?? periodAt(at);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) invalid('period');
    const db = store.system;
    if (!db.get('SELECT 1 FROM platform_admins WHERE user_id=? UNION SELECT 1 FROM platform_model_test_quotas WHERE user_id=? LIMIT 1',
      [id, id])) throw new ApiError('not_found');
    const page = boundPage(c, opts.codeSecret, actor, { id, period });
    const filter = [id, period];
    const count = db.get<{ n: number }>('SELECT count(*) n FROM platform_model_tests WHERE actor_id=? AND period=?', filter)!.n;
    const records = db.all<Job>(`SELECT * FROM platform_model_tests WHERE actor_id=? AND period=?
      ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`, [...filter, page.limit, page.offset]).map(row => jobView(row, at));
    return c.json({ ...page.page(records, count, ['read']), period });
  });

  app.post(quotaPath + '/:user_id', async c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const id = routeId(c.req.param('user_id'), 'user_id');
    const body = strictObject(await json(c), 'body', ['expected_revision', 'limit_milli', 'reason']);
    const expected = int(body.expected_revision, 'expected_revision');
    const limit = int(body.limit_milli, 'limit_milli');
    const reason = field(body.reason, 'reason', 500).trim();
    const op = operation(c, opts.codeSecret, at, actor, body);
    if (!op.key) invalid('Idempotency-Key');
    const period = periodAt(at);
    return store.system.write(db => {
      requirePlatformAdmin(db, actor);
      const previous = replay(op, db);
      if (previous) return previous;
      const row = db.get<Quota>(`SELECT ${quotaColumns} ${quotaJoin} WHERE a.user_id=?`, [period, id]);
      if (!row) throw new ApiError('not_found');
      if (row.revision !== expected) throw conflict('revision_changed', row.revision);
      if (limit < row.spent_milli + row.reserved_milli) throw conflict('model_test_quota_below_usage');
      db.run(`INSERT INTO platform_model_test_quotas(user_id,period,limit_milli,revision) VALUES (?,?,?,1)
        ON CONFLICT(user_id,period) DO UPDATE SET limit_milli=excluded.limit_milli,revision=platform_model_test_quotas.revision+1`, [id, period, limit]);
      audit(db, actor, 'model_test.quota.allocate', id, { period, previous_limit_milli: row.limit_milli, limit_milli: limit, reason }, at);
      return op.complete(db, { status: 200, payload: quotaView({ ...row, revision: row.revision + 1, limit_milli: limit }, period) });
    });
  });

  app.get(testPath, c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const discovery = routeId(c.req.param('job_id'), 'job_id');
    const rawFilter = c.req.query('catalog_item_id');
    const catalogue = rawFilter === undefined ? null : routeId(rawFilter, 'catalog_item_id');
    if (!store.system.get("SELECT 1 FROM provider_channel_jobs WHERE id=? AND kind='discovery'", [discovery])) throw new ApiError('not_found');
    if (catalogue && !store.system.get('SELECT 1 FROM provider_channel_discoveries WHERE discovery_id=? AND catalog_item_id=?',
      [discovery, catalogue])) throw new ApiError('not_found');
    const page = boundPage(c, opts.codeSecret, actor, { discovery, catalogue });
    const column = catalogue ? 'catalog_item_id' : 'discovery_id';
    const filter = [catalogue ?? discovery];
    const count = store.system.get<{ n: number }>(`SELECT count(*) n FROM platform_model_tests WHERE ${column}=?`, filter)!.n;
    const records = store.system.all<Job>(`SELECT * FROM platform_model_tests WHERE ${column}=?
      ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`, [...filter, page.limit, page.offset]).map(row => jobView(row, at));
    const actions = ['read'];
    const test_modes: TestMode[] = [];
    let blocked_reason: string | null = null;
    let requires_tariff = false;
    if (catalogue) {
      try {
        const target = currentTarget(store.system, discovery, catalogue);
        test_modes.push('default');
        if (target.protocol === 'openai_chat') test_modes.push(noThinking);
        requires_tariff = !existingTariff(store.system, target, at);
        const quota = store.system.get<Quota>(`SELECT ${quotaColumns} ${quotaJoin} WHERE a.user_id=?`, [periodAt(at), actor])!;
        if (!opts.masterKey) blocked_reason = 'model_test_key_unavailable';
        else if (quota.revision === 0) blocked_reason = 'model_test_quota_required';
        else if (quota.limit_milli <= quota.spent_milli + quota.reserved_milli) blocked_reason = 'model_test_quota_exhausted';
        else actions.push('run_model_test');
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        blocked_reason = String(error.detail?.reason ?? error.code);
      }
    }
    return c.json({ ...page.page(records, count, actions), probe_protocols: probeProtocols, agent_probe_protocols: agentProbeProtocols, requires_tariff, blocked_reason, output_token_limit: maxOutput, test_modes,
      input_kinds: test_modes.length ? ['text', 'image'] : [], image_output_token_limit: maxImageOutput,
      image_usage_token_limit: maxImageUsage });
  });

  app.post(testPath, async c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const discovery = routeId(c.req.param('job_id'), 'job_id');
    const body = strictObject(await json(c), 'body', ['catalog_item_id', 'test_tariff', 'test_mode', 'input_kind', 'probe_protocol', 'probe_auth', 'probe_profile', 'probe_adaptive_thinking']);
    const protocol = body.probe_protocol as ProbeProtocol | undefined;
    if (protocol !== undefined && !probeProtocols.includes(protocol)) invalid('probe_protocol');
    const auth = body.probe_auth;
    if (auth !== undefined && (!protocol || protocol === 'gemini' || (auth !== 'bearer' && auth !== 'x_api_key'))) invalid('probe_auth');
    if (body.probe_profile !== undefined && (body.probe_profile !== 'agent' || !protocol || protocol === 'gemini')) invalid('probe_profile');
    const profile = body.probe_profile === 'agent' ? 'agent' : 'text';
    const adaptive = body.probe_adaptive_thinking === true;
    if (body.probe_adaptive_thinking !== undefined
      && (typeof body.probe_adaptive_thinking !== 'boolean' || profile !== 'agent' || protocol !== 'anthropic')) {
      invalid('probe_adaptive_thinking');
    }
    const catalogue = routeId(body.catalog_item_id, 'catalog_item_id');
    const custom = parseTariff(body.test_tariff);
    const mode = body.test_mode === undefined ? 'default' : body.test_mode;
    if (mode !== 'default' && mode !== noThinking) invalid('test_mode');
    const inputKind = body.input_kind === undefined ? 'text' : body.input_kind;
    if (inputKind !== 'text' && inputKind !== 'image') invalid('input_kind');
    const key = operation(c, opts.codeSecret, at, actor, body).key;
    if (!key) invalid('Idempotency-Key');
    if (protocol && (inputKind !== 'text' || mode !== 'default')) invalid('probe_protocol');
    // Match the fingerprint stored before the optional mode was introduced.
    const fingerprint = digest(protocol ? [discovery, catalogue, custom, 'protocol', protocol, ...(auth === undefined ? [] : [auth]), ...(profile === 'agent' ? [profile] : []), ...(adaptive ? ['adaptive_thinking'] : [])] : inputKind === 'image' ? [discovery, catalogue, custom, mode, inputKind] :
      mode === 'default' ? [discovery, catalogue, custom] : [discovery, catalogue, custom, mode]);
    const period = periodAt(at);
    const master = opts.masterKey;
    if (!master) throw conflict('model_test_key_unavailable');
    const prepared = await store.system.write(db => {
      requirePlatformAdmin(db, actor);
      const previous = db.get<Job>('SELECT * FROM platform_model_tests WHERE actor_id=? AND request_key=?', [actor, key]);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw conflict('idempotency_mismatch');
        return { previous } as const;
      }
      const target = currentTarget(db, discovery, catalogue);
      if (auth !== undefined && auth !== target.auth && (protocol === target.protocol || new URL(target.base_url).protocol !== 'https:')) invalid('probe_auth');
      if (mode === noThinking && target.protocol !== 'openai_chat') throw conflict('model_test_mode_unsupported');
      const tariff = custom ?? existingTariff(db, target, at);
      if (!tariff) throw conflict('model_test_price_required');
      const amount = reserveFor(tariff, inputKind, profile, adaptive);
      const quota = db.get<Quota>(`SELECT ${quotaColumns} ${quotaJoin} WHERE a.user_id=?`, [period, actor])!;
      if (quota.revision === 0) throw conflict('model_test_quota_required');
      if (quota.limit_milli - quota.reserved_milli - quota.spent_milli < amount) throw conflict('model_test_quota_exhausted');
      if (db.get(`SELECT 1 FROM platform_model_tests WHERE actor_id=? AND status='running'
        AND created_at >= CASE probe_adaptive_thinking WHEN 1 THEN ? ELSE ? END LIMIT 1`,
        [actor, iso(at - adaptiveTimeoutMs), iso(at - timeoutMs)])) throw conflict('model_test_in_progress');
      const id = `mtest_${ulid()}`;
      db.run('UPDATE platform_model_test_quotas SET reserved_milli=reserved_milli+? WHERE user_id=? AND period=?', [amount, actor, period]);
      db.run(`INSERT INTO platform_model_tests(id,discovery_id,catalog_item_id,raw_model,provider_id,provider_revision,account_id,endpoint_id,endpoint_revision,
        actor_id,period,request_key,fingerprint,created_at,status,reserved_milli,tariff_json,test_mode,input_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?)`,
      [id, discovery, catalogue, target.raw_model, target.provider_id, target.provider_revision, target.account_id, target.endpoint_id,
        target.endpoint_revision, actor, period, key, fingerprint, iso(at), amount, JSON.stringify(tariff), mode, inputKind]);
      audit(db, actor, 'model_test.reserve', id, { period, reserved_milli: amount, test_mode: mode, input_kind: inputKind,
        ...(adaptive && { probe_adaptive_thinking: true, prompt: adaptivePrompt }) }, at);
      if (protocol) {
        if (auth === 'bearer' || auth === 'x_api_key') target.auth = auth;
        db.run('UPDATE platform_model_tests SET probe_protocol=?,probe_auth=?,probe_profile=?,probe_adaptive_thinking=? WHERE id=?',
          [protocol, protocol === 'gemini' ? null : target.auth, profile === 'agent' ? profile : null, Number(adaptive), id]);
        target.protocol = protocol;
      }
      return { id, target, tariff, amount } as const;
    });
    if ('previous' in prepared) return c.json(jobView(prepared.previous!, at), 202);
    const { id, target, tariff, amount } = prepared;
    const outcome = await execute(target, tariff, mode, inputKind, profile, adaptive, master, amount, opts.providerModelProbeFetch ?? postModelProbeOverHttp);
    const finished = opts.now();
    const recorded = await store.system.write(db => {
      const latest = db.get<Job>('SELECT * FROM platform_model_tests WHERE id=?', [id])!;
      if (latest.status !== 'running') return latest;
      if (outcome.charged_milli !== null) db.run(`UPDATE platform_model_test_quotas SET reserved_milli=reserved_milli-?,spent_milli=spent_milli+?
        WHERE user_id=? AND period=?`, [amount, outcome.charged_milli, actor, period]);
      db.run(`UPDATE platform_model_tests SET status=?,reason_code=?,completed_at=?,charged_milli=?,usage_json=? WHERE id=?`,
        [outcome.status, outcome.reason_code, iso(finished), outcome.charged_milli, outcome.usage ? JSON.stringify(outcome.usage) : null, id]);
      audit(db, actor, 'model_test.finish', id, { status: outcome.status, charged_milli: outcome.charged_milli,
        reason_code: outcome.reason_code, test_mode: mode, input_kind: inputKind }, finished);
      return db.get<Job>('SELECT * FROM platform_model_tests WHERE id=?', [id])!;
    });
    if (protocol && (outcome.status === 'succeeded' || outcome.status === 'failed'
      && (profile === 'agent' || routeDenials.includes(outcome.reason_code ?? '')))) opts.onConfigChange?.();
    return c.json(jobView(recorded, finished), 202);
  });

  app.post(testPath + '/:test_id/reconcile', async c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const discovery = routeId(c.req.param('job_id'), 'job_id');
    const test = routeId(c.req.param('test_id'), 'test_id');
    const body = strictObject(await json(c), 'body', ['charged_milli', 'reason', 'evidence_reference']);
    const charged = int(body.charged_milli, 'charged_milli');
    const reason = field(body.reason, 'reason', 500).trim();
    const evidence = field(body.evidence_reference, 'evidence_reference', 250).trim();
    const op = operation(c, opts.codeSecret, at, actor, body);
    if (!op.key) invalid('Idempotency-Key');
    return store.system.write(db => {
      requirePlatformAdmin(db, actor);
      const cached = replay(op, db);
      if (cached) return cached;
      const job = db.get<Job>('SELECT * FROM platform_model_tests WHERE id=? AND discovery_id=?', [test, discovery]);
      if (!job) throw new ApiError('not_found');
      if (!canReconcile(job, at)) throw conflict('model_test_not_pending_reconciliation');
      if (charged > job.reserved_milli) throw conflict('cost_outside_reservation');
      const reconciliation = { actor_id: actor, reconciled_at: iso(at), reason, evidence_reference: evidence };
      db.run(`UPDATE platform_model_test_quotas SET reserved_milli=reserved_milli-?,spent_milli=spent_milli+?
        WHERE user_id=? AND period=?`, [job.reserved_milli, charged, job.actor_id, job.period]);
      db.run(`UPDATE platform_model_tests SET status='failed',reason_code='reconciled_manually',completed_at=coalesce(completed_at,?),
        charged_milli=?,reconciliation_json=? WHERE id=?`, [iso(at), charged, JSON.stringify(reconciliation), test]);
      audit(db, actor, 'model_test.reconcile', test, { ...reconciliation, charged_milli: charged }, at);
      return op.complete(db, { status: 200, payload: jobView(db.get<Job>('SELECT * FROM platform_model_tests WHERE id=?', [test])!, at) });
    });
  });
}
