import { Hono } from 'hono';
import type {
  Env, User, AIConfig, FixSession, FixStep, CompanionJob, CompanionCapabilities,
} from '../types';
import { authMiddleware } from '../middleware/auth';
import { decrypt } from '../services/encryption';
import { getUserCompanionStatus } from '../services/companionAuth';
import {
  getReadToolsForCapabilities,
  SUBMIT_FIX_PLAN_TOOL,
  READ_TOOL_TO_COMPANION_ACTION,
  WRITE_ACTION_CATALOG,
  enforceRiskFloor,
  buildStepPreview,
  type ClaudeToolDef,
} from '../services/fixCatalog';
import { runWorkerReadTool, dispatchNextApprovedStep } from '../services/fixExecutor';
import { getStats, getContainers } from '../services/unraidClient';

type ClaudeBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

interface ClaudeResp {
  content: ClaudeBlock[];
  stop_reason: string;
}

async function callClaudeFix(
  apiKey: string,
  model: string,
  system: string,
  messages: Array<{ role: string; content: unknown }>,
  tools: ClaudeToolDef[],
  forceTool?: string,
): Promise<ClaudeResp> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: 4096,
    system,
    messages,
    tools,
  };
  if (forceTool) {
    body.tool_choice = { type: 'tool', name: forceTool };
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Claude API error: ${res.status} ${await res.text()}`);
  return res.json() as Promise<ClaudeResp>;
}

function buildFixSystemPrompt(caps: CompanionCapabilities): string {
  return [
    'You are an expert Unraid system administrator preparing a safe, concrete remediation plan for a specific Detective finding.',
    'First, use the available read-only inspection tools to examine the ACTUAL state on the server (container inspect, Unraid XML templates, disk usage, share configs, etc.). Do not guess paths or XML contents.',
    'When you have enough evidence, call `submit_fix_plan` with an ordered list of concrete steps.',
    '',
    'Important rules:',
    '- Only propose actions supported by the companion capabilities:',
    `  docker_socket=${!!caps.docker_socket}, templates=${!!caps.templates}, shares=${!!caps.shares}, boot_config=${!!caps.boot_config}, cache=${!!caps.cache}, appdata=${!!caps.appdata}, allow_reviewed_shell=${!!caps.allow_reviewed_shell}, host_shell=${!!caps.host_shell}.`,
    `  Mounted paths allowed for fs.read_file / fs.edit_file: ${(caps.allowed_paths ?? []).join(', ') || 'none'}.`,
    '- NEVER put read-only inspection or diagnostic steps inside `submit_fix_plan`. Perform ALL inspection during the tool-calling stage using your read-only tools first, then submit ONLY concrete remediation changes in `submit_fix_plan`.',
    '- NEVER propose `fs.edit_file` on a path outside the mounted allowed paths above. For host files outside mounted paths, use `shell.run` (creating a `.bak` copy first) if `allow_reviewed_shell && host_shell` are enabled, or put it in `manual_fallback`.',
    caps.allow_reviewed_shell && caps.host_shell
      ? '- `shell.run` executes directly on the Unraid host via nsenter: use real Unraid host paths (/boot, /mnt/cache, /mnt/user) and host tools (mover, smartctl, btrfs, virsh, sysctl, etc.).'
      : caps.allow_reviewed_shell
        ? '- `shell.run` executes inside the Alpine companion container (no host_shell/nsenter): mounted host directories are at /host/templates, /host/shares, /host/cache, /host/appdata.'
        : '',
    '- For Unraid Docker container config/mount/env/memory/log-limit changes, ALWAYS patch the Unraid XML template (`unraid.patch_template`) AND recreate the container (`docker.recreate_container`), so Unraid WebGUI does not overwrite the fix later.',
    '- When using `unraid.patch_template` or `fs.edit_file`, pass exact `replacements: [{ find, replace }]` copied verbatim from the file you read, plus `expected_sha256` if available.',
    '- Only use `shell.run` if `allow_reviewed_shell` is true AND no structured primitive can do the job.',
    '- Every step must clearly explain `impact` (downtime, streams dropped, files deleted) and `rollback_hint`.',
    '- If part of the fix cannot be automated, put it in `manual_fallback`.',
  ].join('\n');
}

interface ProposedStepInput {
  action_type: string;
  params: Record<string, unknown>;
  title: string;
  rationale: string;
  impact: string;
  risk: string;
  reversible: boolean;
  rollback_hint?: string;
}

async function persistFixPlan(
  env: Env,
  sessionId: string,
  plan: { plan_summary?: string; manual_fallback?: string; steps?: ProposedStepInput[] },
  fileSnapshots: Record<string, { path: string; content: string; sha256?: string }>,
  caps: CompanionCapabilities,
): Promise<void> {
  await env.DB.prepare('DELETE FROM detective_fix_steps WHERE session_id = ?').bind(sessionId).run();

  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const inserts: D1PreparedStatement[] = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    const spec = WRITE_ACTION_CATALOG[s.action_type];
    if (!spec) continue;
    if (spec.requiresCapability && !caps[spec.requiresCapability]) continue;

    const params = s.params ?? {};
    const risk = enforceRiskFloor(s.action_type, s.risk, params);
    const preview = buildStepPreview(s.action_type, params, fileSnapshots);

    inserts.push(
      env.DB.prepare(
        `INSERT INTO detective_fix_steps
           (session_id, step_order, action_type, params_json, title, rationale, impact, risk, reversible, rollback_hint, preview_diff)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        sessionId,
        i,
        s.action_type,
        JSON.stringify(params),
        String(s.title ?? s.action_type).slice(0, 140),
        String(s.rationale ?? ''),
        String(s.impact ?? ''),
        risk,
        s.reversible ? 1 : 0,
        s.rollback_hint ?? null,
        preview,
      ),
    );
  }

  if (inserts.length > 0) {
    await env.DB.batch(inserts);
  }

  await env.DB.prepare(
    `UPDATE detective_fix_sessions
     SET status = 'ready', plan_summary = ?, manual_fallback = ?, updated_at = unixepoch()
     WHERE id = ?`,
  ).bind(plan.plan_summary ?? '', plan.manual_fallback ?? null, sessionId).run();
}

async function processClaudeTurn(
  env: Env,
  session: FixSession,
  agentId: string,
  caps: CompanionCapabilities,
  aiApiKey: string,
  model: string,
  serverUrl: string,
  serverApiKey: string,
  messages: Array<{ role: string; content: unknown }>,
  inspectionLog: string[],
  fileSnapshots: Record<string, { path: string; content: string; sha256?: string }>,
  forceSubmit = false,
): Promise<void> {
  const readTools = getReadToolsForCapabilities(caps);
  const tools = [...readTools, SUBMIT_FIX_PLAN_TOOL];
  const system = buildFixSystemPrompt(caps);

  const resp = await callClaudeFix(
    aiApiKey,
    model,
    system,
    messages,
    tools,
    forceSubmit ? 'submit_fix_plan' : undefined,
  );

  messages.push({ role: 'assistant', content: resp.content });

  const toolCalls = resp.content.filter((b): b is Extract<ClaudeBlock, { type: 'tool_use' }> => b.type === 'tool_use');
  const submitCall = toolCalls.find(t => t.name === 'submit_fix_plan');

  if (submitCall) {
    await env.DB.prepare(
      `UPDATE detective_fix_sessions
       SET messages_json = ?, inspection_log_json = ?, file_snapshots_json = ?, updated_at = unixepoch()
       WHERE id = ?`,
    ).bind(
      JSON.stringify(messages),
      JSON.stringify(inspectionLog),
      JSON.stringify(fileSnapshots),
      session.id,
    ).run();

    await persistFixPlan(
      env,
      session.id,
      submitCall.input as { plan_summary?: string; manual_fallback?: string; steps?: ProposedStepInput[] },
      fileSnapshots,
      caps,
    );
    return;
  }

  if (toolCalls.length === 0) {
    // Claude replied with text without calling submit_fix_plan — force plan submission
    messages.push({ role: 'user', content: 'Now call submit_fix_plan with your concrete steps.' });
    const forced = await callClaudeFix(aiApiKey, model, system, messages, tools, 'submit_fix_plan');
    const forcedSubmit = forced.content.find(
      (b): b is Extract<ClaudeBlock, { type: 'tool_use' }> => b.type === 'tool_use' && b.name === 'submit_fix_plan',
    );
    messages.push({ role: 'assistant', content: forced.content });
    await env.DB.prepare(
      `UPDATE detective_fix_sessions
       SET messages_json = ?, inspection_log_json = ?, file_snapshots_json = ?, updated_at = unixepoch()
       WHERE id = ?`,
    ).bind(
      JSON.stringify(messages),
      JSON.stringify(inspectionLog),
      JSON.stringify(fileSnapshots),
      session.id,
    ).run();

    await persistFixPlan(
      env,
      session.id,
      (forcedSubmit?.input ?? { plan_summary: 'Unable to generate automated steps.', steps: [] }) as {
        plan_summary?: string;
        manual_fallback?: string;
        steps?: ProposedStepInput[];
      },
      fileSnapshots,
      caps,
    );
    return;
  }

  // Dispatch read tools: Worker-direct tools run immediately; companion tools queue jobs
  const immediateResults: Array<{ type: 'tool_result'; tool_use_id: string; content: string }> = [];
  const expiresAt = Math.floor(Date.now() / 1000) + 120;
  let queuedCount = 0;

  for (const call of toolCalls) {
    const companionAction = READ_TOOL_TO_COMPANION_ACTION[call.name];
    if (companionAction) {
      queuedCount++;
      inspectionLog.push(`${companionAction}(${JSON.stringify(call.input)})`);
      await env.DB.prepare(
        `INSERT INTO companion_jobs
           (user_id, agent_id, session_id, tool_use_id, kind, action_type, params_json, expires_at)
         VALUES (?, ?, ?, ?, 'read', ?, ?, ?)`,
      ).bind(
        session.user_id,
        agentId,
        session.id,
        call.id,
        companionAction,
        JSON.stringify(call.input ?? {}),
        expiresAt,
      ).run();
    } else {
      inspectionLog.push(`${call.name}(${JSON.stringify(call.input)})`);
      const out = await runWorkerReadTool(call.name, call.input ?? {}, serverUrl, serverApiKey)
        .catch(e => `Error: ${e instanceof Error ? e.message : String(e)}`);
      immediateResults.push({ type: 'tool_result', tool_use_id: call.id, content: out });
    }
  }

  if (immediateResults.length > 0 && queuedCount === 0) {
    // All tools were Worker-direct — append results and advance immediately
    messages.push({ role: 'user', content: immediateResults });
    await processClaudeTurn(
      env,
      session,
      agentId,
      caps,
      aiApiKey,
      model,
      serverUrl,
      serverApiKey,
      messages,
      inspectionLog,
      fileSnapshots,
      session.round >= 5,
    );
    return;
  }

  // Save immediate results (if any) in messages? No, Claude requires all tool_results for an assistant turn
  // in a single user message. So we only persist messages now; /advance will collect both immediate & companion results.
  if (immediateResults.length > 0) {
    // Store immediate results as already-succeeded companion_jobs? Simpler: store in a synthetic completed job row
    for (const r of immediateResults) {
      await env.DB.prepare(
        `INSERT INTO companion_jobs
           (user_id, agent_id, session_id, tool_use_id, kind, action_type, params_json, status, result_json, completed_at, expires_at)
         VALUES (?, ?, ?, ?, 'read', 'worker.direct', '{}', 'succeeded', ?, unixepoch(), ?)`,
      ).bind(session.user_id, agentId, session.id, r.tool_use_id, JSON.stringify(r.content), expiresAt).run();
    }
  }

  await env.DB.prepare(
    `UPDATE detective_fix_sessions
     SET round = round + 1, messages_json = ?, inspection_log_json = ?, file_snapshots_json = ?, updated_at = unixepoch()
     WHERE id = ?`,
  ).bind(
    JSON.stringify(messages),
    JSON.stringify(inspectionLog),
    JSON.stringify(fileSnapshots),
    session.id,
  ).run();
}

// ── Routes ───────────────────────────────────────────────────────────────────

const detectiveFix = new Hono<{ Bindings: Env; Variables: { user: User } }>();

detectiveFix.use('*', authMiddleware);

async function loadSessionPayload(env: Env, userId: string, sessionId: string) {
  const session = await env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE id = ? AND user_id = ?`,
  ).bind(sessionId, userId).first<FixSession>();
  if (!session) return null;

  const [stepsRes, companion] = await Promise.all([
    env.DB.prepare(`SELECT * FROM detective_fix_steps WHERE session_id = ? ORDER BY step_order ASC`)
      .bind(sessionId).all<FixStep>(),
    getUserCompanionStatus(env, userId),
  ]);

  return {
    session: {
      ...session,
      inspection_log: JSON.parse(session.inspection_log_json) as string[],
      verification: session.verification_json ? JSON.parse(session.verification_json) : null,
    },
    steps: stepsRes.results,
    companion_online: companion.online,
  };
}

detectiveFix.get('/by-finding', async (c) => {
  const user = c.get('user');
  const invId = c.req.query('investigation_id') ?? '';
  const idx = parseInt(c.req.query('finding_index') ?? '-99', 10);
  if (!invId || Number.isNaN(idx) || idx < -1) return c.json({ error: 'Invalid query.' }, 400);

  const row = await c.env.DB.prepare(
    `SELECT id FROM detective_fix_sessions
     WHERE user_id = ? AND investigation_id = ? AND finding_index = ?
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(user.id, invId, idx).first<{ id: string }>();

  const companion = await getUserCompanionStatus(c.env, user.id);
  if (!row) {
    return c.json({ session: null, steps: [], companion_online: companion.online, has_agent: !!companion.agent });
  }

  const payload = await loadSessionPayload(c.env, user.id, row.id);
  return c.json({ ...payload, has_agent: !!companion.agent });
});

detectiveFix.post('/start', async (c) => {
  const user = c.get('user');
  const { investigation_id, finding_index } = await c.req.json<{ investigation_id: string; finding_index: number }>();

  const [invRow, serverRow, configRow, companion] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM detective_investigations WHERE id = ? AND user_id = ?`)
      .bind(investigation_id, user.id).first<{ problem: string; summary: string; root_cause: string; evidence: string; findings: string }>(),
    c.env.DB.prepare(`SELECT url, api_key FROM servers WHERE user_id = ?`).bind(user.id).first<{ url: string; api_key: string }>(),
    c.env.DB.prepare(`SELECT * FROM ai_configs WHERE user_id = ?`).bind(user.id).first<AIConfig>(),
    getUserCompanionStatus(c.env, user.id),
  ]);

  if (!invRow) return c.json({ error: 'Investigation not found.' }, 404);
  if (!serverRow) return c.json({ error: 'No Unraid server configured.' }, 400);
  if (!configRow || configRow.provider !== 'claude') {
    return c.json({ error: 'AI Detective Fix requires Claude in Settings → AI Provider.' }, 400);
  }
  if (!companion.agent || !companion.online) {
    return c.json({ error: 'Unraid Companion Agent is offline. Configure and start it in Settings → Companion.' }, 400);
  }

  const findings = JSON.parse(invRow.findings) as Array<{ issue: string; cause: string; fix: string }>;
  const isWhole = finding_index === -1;
  const finding = isWhole ? null : findings[finding_index];
  if (!isWhole && !finding) return c.json({ error: 'Finding not found.' }, 404);

  const [serverApiKey, aiApiKey] = await Promise.all([
    decrypt(serverRow.api_key, c.env),
    decrypt(configRow.api_key, c.env),
  ]);

  let promptContent = '';
  let findingJson = '';

  if (isWhole) {
    const resolvedRes = await c.env.DB.prepare(
      `SELECT finding_index FROM detective_finding_states WHERE investigation_id = ? AND user_id = ? AND resolved = 1`,
    ).bind(investigation_id, user.id).all<{ finding_index: number }>();
    const resolvedSet = new Set(resolvedRes.results.map(r => r.finding_index));
    const evidence = JSON.parse(invRow.evidence ?? '[]') as string[];

    promptContent = [
      `Original problem: "${invRow.problem}"`,
      `Investigation summary: ${invRow.summary}`,
      `Root cause: ${invRow.root_cause}`,
      evidence.length ? `\nEvidence:\n${evidence.map(e => `- ${e}`).join('\n')}` : '',
      `\nFindings:`,
      ...findings.map((f, i) => `[${i}] ${resolvedSet.has(i) ? '[already resolved] ' : '[unresolved] '}${f.issue}\n  Cause: ${f.cause}\n  Suggested fix: ${f.fix}`),
      `\nMultiple findings often share a single root cause. Deduplicate overlapping findings and produce ONE coordinated, properly ordered remediation plan addressing the underlying cause.`,
      `Inspect the live system with your read-only tools, then call submit_fix_plan.`,
    ].filter(Boolean).join('\n');
    findingJson = JSON.stringify({ whole_investigation: true, problem: invRow.problem, findings });
  } else {
    promptContent = [
      `Original problem: "${invRow.problem}"`,
      `Investigation summary: ${invRow.summary}`,
      `Root cause: ${invRow.root_cause}`,
      `\nTarget finding to remediate:`,
      `- Issue: ${finding!.issue}`,
      `- Cause: ${finding!.cause}`,
      `- Suggested fix: ${finding!.fix}`,
      `\nInspect the live system with your read-only tools, then call submit_fix_plan.`,
    ].join('\n');
    findingJson = JSON.stringify(finding);
  }

  const initialMessages = [{ role: 'user', content: promptContent }];

  await c.env.DB.prepare(
    `INSERT INTO detective_fix_sessions (user_id, investigation_id, finding_index, finding_json, messages_json)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(user.id, investigation_id, finding_index, findingJson, JSON.stringify(initialMessages)).run();

  const session = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
  ).bind(user.id).first<FixSession>();

  await processClaudeTurn(
    c.env,
    session!,
    companion.agent.id,
    companion.capabilities,
    aiApiKey,
    configRow.default_model,
    serverRow.url,
    serverApiKey,
    initialMessages,
    [],
    {},
    false,
  );

  return c.json(await loadSessionPayload(c.env, user.id, session!.id));
});

detectiveFix.post('/:id/advance', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');
  const session = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE id = ? AND user_id = ?`,
  ).bind(sessionId, user.id).first<FixSession>();
  if (!session) return c.json({ error: 'Fix session not found.' }, 404);

  if (session.status !== 'inspecting') {
    return c.json(await loadSessionPayload(c.env, user.id, sessionId));
  }

  const jobsRes = await c.env.DB.prepare(
    `SELECT * FROM companion_jobs WHERE session_id = ? AND kind = 'read' ORDER BY created_at ASC`,
  ).bind(sessionId).all<CompanionJob>();

  const pending = jobsRes.results.filter(j => j.status === 'pending' || j.status === 'claimed');
  if (pending.length > 0) {
    return c.json(await loadSessionPayload(c.env, user.id, sessionId));
  }

  // All read jobs for this round are done — feed results back to Claude
  const [serverRow, configRow, companion] = await Promise.all([
    c.env.DB.prepare(`SELECT url, api_key FROM servers WHERE user_id = ?`).bind(user.id).first<{ url: string; api_key: string }>(),
    c.env.DB.prepare(`SELECT * FROM ai_configs WHERE user_id = ?`).bind(user.id).first<AIConfig>(),
    getUserCompanionStatus(c.env, user.id),
  ]);
  if (!serverRow || !configRow || !companion.agent) {
    return c.json({ error: 'Missing server, AI config, or companion.' }, 400);
  }

  const [serverApiKey, aiApiKey] = await Promise.all([
    decrypt(serverRow.api_key, c.env),
    decrypt(configRow.api_key, c.env),
  ]);

  const messages = JSON.parse(session.messages_json) as Array<{ role: string; content: unknown }>;
  const inspectionLog = JSON.parse(session.inspection_log_json) as string[];
  const fileSnapshots = JSON.parse(session.file_snapshots_json) as Record<string, { path: string; content: string; sha256?: string }>;

  // Find tool_use_ids from the last assistant message
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
  const lastBlocks = (Array.isArray(lastAssistant?.content) ? lastAssistant.content : []) as ClaudeBlock[];
  const expectedIds = new Set(lastBlocks.filter(b => b.type === 'tool_use').map(b => b.id));

  const toolResults: Array<{ type: 'tool_result'; tool_use_id: string; content: string }> = [];
  for (const job of jobsRes.results) {
    if (!job.tool_use_id || !expectedIds.has(job.tool_use_id)) continue;
    let contentStr = '';
    if (job.status === 'succeeded' && job.result_json) {
      const parsed = JSON.parse(job.result_json) as unknown;
      if (parsed && typeof parsed === 'object' && 'path' in parsed && 'content' in parsed) {
        const snap = parsed as { path: string; content: string; sha256?: string };
        fileSnapshots[snap.path] = snap;
      }
      contentStr = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
    } else {
      contentStr = `Error: ${job.error ?? job.status}`;
    }
    toolResults.push({
      type: 'tool_result',
      tool_use_id: job.tool_use_id,
      content: contentStr.slice(0, 12000),
    });
  }

  if (toolResults.length > 0) {
    messages.push({ role: 'user', content: toolResults });
  }

  await processClaudeTurn(
    c.env,
    session,
    companion.agent.id,
    companion.capabilities,
    aiApiKey,
    configRow.default_model,
    serverRow.url,
    serverApiKey,
    messages,
    inspectionLog,
    fileSnapshots,
    session.round >= 5,
  );

  return c.json(await loadSessionPayload(c.env, user.id, sessionId));
});

detectiveFix.get('/:id', async (c) => {
  const user = c.get('user');
  const payload = await loadSessionPayload(c.env, user.id, c.req.param('id'));
  if (!payload) return c.json({ error: 'Fix session not found.' }, 404);
  return c.json(payload);
});

detectiveFix.post('/:id/revise', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');
  const { message } = await c.req.json<{ message: string }>();
  if (!message?.trim()) return c.json({ error: 'Revision message required.' }, 400);

  const session = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE id = ? AND user_id = ?`,
  ).bind(sessionId, user.id).first<FixSession>();
  if (!session) return c.json({ error: 'Fix session not found.' }, 404);
  if (session.status !== 'ready') return c.json({ error: 'Can only revise a plan in ready state.' }, 400);

  const [configRow, companion] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM ai_configs WHERE user_id = ?`).bind(user.id).first<AIConfig>(),
    getUserCompanionStatus(c.env, user.id),
  ]);
  if (!configRow || !companion.agent) return c.json({ error: 'Missing AI config or companion.' }, 400);

  const aiApiKey = await decrypt(configRow.api_key, c.env);
  const messages = JSON.parse(session.messages_json) as Array<{ role: string; content: unknown }>;
  const fileSnapshots = JSON.parse(session.file_snapshots_json) as Record<string, { path: string; content: string; sha256?: string }>;

  // Satisfy the previous submit_fix_plan tool_use before adding user revision
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
  const lastBlocks = (Array.isArray(lastAssistant?.content) ? lastAssistant.content : []) as ClaudeBlock[];
  const submitBlock = lastBlocks.find(
    (b): b is Extract<ClaudeBlock, { type: 'tool_use' }> => b.type === 'tool_use' && b.name === 'submit_fix_plan',
  );
  if (submitBlock) {
    messages.push({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: submitBlock.id, content: `User requested revision: ${message.trim()}` },
      ],
    });
  } else {
    messages.push({ role: 'user', content: `Revise the plan: ${message.trim()}` });
  }

  const resp = await callClaudeFix(
    aiApiKey,
    configRow.default_model,
    buildFixSystemPrompt(companion.capabilities),
    messages,
    [SUBMIT_FIX_PLAN_TOOL],
    'submit_fix_plan',
  );

  messages.push({ role: 'assistant', content: resp.content });
  const newSubmit = resp.content.find(
    (b): b is Extract<ClaudeBlock, { type: 'tool_use' }> => b.type === 'tool_use' && b.name === 'submit_fix_plan',
  );

  await c.env.DB.prepare(
    `UPDATE detective_fix_sessions SET messages_json = ?, updated_at = unixepoch() WHERE id = ?`,
  ).bind(JSON.stringify(messages), sessionId).run();

  if (newSubmit) {
    await persistFixPlan(
      c.env,
      sessionId,
      newSubmit.input as { plan_summary?: string; manual_fallback?: string; steps?: ProposedStepInput[] },
      fileSnapshots,
      companion.capabilities,
    );
  }

  return c.json(await loadSessionPayload(c.env, user.id, sessionId));
});

detectiveFix.post('/:id/approve', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');
  const { step_ids, confirm_high_risk } = await c.req.json<{ step_ids: string[]; confirm_high_risk?: boolean }>();

  const session = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE id = ? AND user_id = ?`,
  ).bind(sessionId, user.id).first<FixSession>();
  if (!session) return c.json({ error: 'Fix session not found.' }, 404);
  if (session.status !== 'ready') return c.json({ error: 'Session is not ready for approval.' }, 400);

  const stepsRes = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_steps WHERE session_id = ? ORDER BY step_order ASC`,
  ).bind(sessionId).all<FixStep>();

  const selectedSet = new Set(step_ids ?? []);
  const selectedSteps = stepsRes.results.filter(s => selectedSet.has(s.id));
  if (selectedSteps.length === 0) return c.json({ error: 'Select at least one step to apply.' }, 400);

  const hasHighRisk = selectedSteps.some(s => s.risk === 'high');
  if (hasHighRisk && !confirm_high_risk) {
    return c.json({ error: 'High-risk steps require explicit confirmation.' }, 400);
  }

  const updates: D1PreparedStatement[] = [];
  for (const s of stepsRes.results) {
    if (selectedSet.has(s.id)) {
      updates.push(
        c.env.DB.prepare(`UPDATE detective_fix_steps SET status = 'approved', approved_at = unixepoch() WHERE id = ?`).bind(s.id),
      );
    } else {
      updates.push(
        c.env.DB.prepare(`UPDATE detective_fix_steps SET status = 'skipped' WHERE id = ?`).bind(s.id),
      );
    }
  }
  updates.push(
    c.env.DB.prepare(`UPDATE detective_fix_sessions SET status = 'executing', updated_at = unixepoch() WHERE id = ?`).bind(sessionId),
  );
  await c.env.DB.batch(updates);

  await dispatchNextApprovedStep(c.env, sessionId);
  return c.json(await loadSessionPayload(c.env, user.id, sessionId));
});

detectiveFix.post('/:id/rollback/:stepId', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');
  const stepId = c.req.param('stepId');

  const step = await c.env.DB.prepare(
    `SELECT s.* FROM detective_fix_steps s
     JOIN detective_fix_sessions fs ON fs.id = s.session_id
     WHERE s.id = ? AND s.session_id = ? AND fs.user_id = ?`,
  ).bind(stepId, sessionId, user.id).first<FixStep>();

  if (!step) return c.json({ error: 'Step not found.' }, 404);
  if (!step.backup_path) return c.json({ error: 'No backup file recorded for this step.' }, 400);

  const params = JSON.parse(step.params_json) as Record<string, unknown>;
  let targetPath = params.path ? String(params.path) : '';
  if (!targetPath && step.action_type === 'unraid.patch_template') {
    const idx = step.backup_path.indexOf('.bak.');
    targetPath = idx !== -1 ? step.backup_path.slice(0, idx) : '';
  }
  if (!targetPath) return c.json({ error: 'Cannot determine target path for rollback.' }, 400);

  const companion = await getUserCompanionStatus(c.env, user.id);
  if (!companion.agent || !companion.online) {
    return c.json({ error: 'Companion agent is offline.' }, 400);
  }

  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  await c.env.DB.prepare(
    `INSERT INTO companion_jobs
       (user_id, agent_id, session_id, step_id, kind, action_type, params_json, expires_at)
     VALUES (?, ?, ?, ?, 'write', 'fs.restore_backup', ?, ?)`,
  ).bind(
    user.id,
    companion.agent.id,
    sessionId,
    step.id,
    JSON.stringify({ backup_path: step.backup_path, target_path: targetPath }),
    expiresAt,
  ).run();

  await c.env.DB.prepare(`UPDATE detective_fix_steps SET status = 'rolled_back' WHERE id = ?`).bind(step.id).run();
  return c.json(await loadSessionPayload(c.env, user.id, sessionId));
});

detectiveFix.post('/:id/verify', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');

  const session = await c.env.DB.prepare(
    `SELECT * FROM detective_fix_sessions WHERE id = ? AND user_id = ?`,
  ).bind(sessionId, user.id).first<FixSession>();
  if (!session) return c.json({ error: 'Fix session not found.' }, 404);

  const [serverRow, configRow, stepsRes] = await Promise.all([
    c.env.DB.prepare(`SELECT url, api_key FROM servers WHERE user_id = ?`).bind(user.id).first<{ url: string; api_key: string }>(),
    c.env.DB.prepare(`SELECT * FROM ai_configs WHERE user_id = ?`).bind(user.id).first<AIConfig>(),
    c.env.DB.prepare(`SELECT title, status, output_text, error FROM detective_fix_steps WHERE session_id = ? ORDER BY step_order`).bind(sessionId).all<FixStep>(),
  ]);

  if (!serverRow || !configRow) return c.json({ error: 'Missing server or AI config.' }, 400);
  const [serverApiKey, aiApiKey] = await Promise.all([
    decrypt(serverRow.api_key, c.env),
    decrypt(configRow.api_key, c.env),
  ]);

  const [stats, containers] = await Promise.allSettled([
    getStats(serverRow.url, serverApiKey),
    getContainers(serverRow.url, serverApiKey),
  ]);

  const parsedFinding = JSON.parse(session.finding_json) as {
    whole_investigation?: boolean;
    problem?: string;
    findings?: Array<{ issue: string; cause: string }>;
    issue?: string;
    cause?: string;
  };
  const isWhole = session.finding_index === -1 && Array.isArray(parsedFinding.findings);
  const prompt = isWhole
    ? [
        `Verify whether the following Unraid investigation and its findings are now resolved:`,
        `Problem: ${parsedFinding.problem ?? ''}`,
        ...parsedFinding.findings!.map((f, i) => `[${i}] ${f.issue} — ${f.cause}`),
        `\nExecuted steps:`,
        ...stepsRes.results.map(s => `- ${s.title}: ${s.status} ${s.error ? `(error: ${s.error})` : ''}`),
        `\nLive stats: ${stats.status === 'fulfilled' ? JSON.stringify(stats.value) : 'unavailable'}`,
        `Running containers: ${containers.status === 'fulfilled' ? containers.value.filter(ct => ct.status === 'running').map(ct => ct.name).join(', ') : 'unavailable'}`,
        `\nRespond ONLY with JSON: { "resolved": boolean, "resolved_finding_indices": number[], "summary": "<1-2 sentence verification>" }`,
      ].join('\n')
    : [
        `Verify whether the following Unraid issue is now resolved:`,
        `Issue: ${parsedFinding.issue ?? ''}`,
        `Cause: ${parsedFinding.cause ?? ''}`,
        `\nExecuted steps:`,
        ...stepsRes.results.map(s => `- ${s.title}: ${s.status} ${s.error ? `(error: ${s.error})` : ''}`),
        `\nLive stats: ${stats.status === 'fulfilled' ? JSON.stringify(stats.value) : 'unavailable'}`,
        `Running containers: ${containers.status === 'fulfilled' ? containers.value.filter(ct => ct.status === 'running').map(ct => ct.name).join(', ') : 'unavailable'}`,
        `\nRespond ONLY with JSON: { "resolved": boolean, "summary": "<1-2 sentence verification>" }`,
      ].join('\n');

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': aiApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: configRow.default_model,
      max_tokens: 512,
      messages: [
        { role: 'user', content: prompt },
        { role: 'assistant', content: '{' },
      ],
    }),
  });

  let verification: { resolved: boolean; resolved_finding_indices?: number[]; summary: string } = {
    resolved: false,
    summary: 'Verification check completed.',
  };
  if (res.ok) {
    const data = await res.json() as { content: Array<{ text?: string }> };
    const raw = '{' + (data.content[0]?.text ?? '}');
    try {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      verification = JSON.parse(raw.slice(start, end + 1)) as typeof verification;
    } catch { /* keep default */ }
  }

  let resolvedIndices: number[] = [];
  if (isWhole) {
    const maxIdx = parsedFinding.findings!.length - 1;
    const rawIndices = Array.isArray(verification.resolved_finding_indices)
      ? verification.resolved_finding_indices.filter(i => Number.isInteger(i) && i >= 0 && i <= maxIdx)
      : [];
    resolvedIndices = rawIndices.length > 0
      ? rawIndices
      : (verification.resolved ? parsedFinding.findings!.map((_, i) => i) : []);
  } else {
    resolvedIndices = verification.resolved ? [session.finding_index] : [];
  }
  verification.resolved_finding_indices = resolvedIndices;

  await c.env.DB.prepare(
    `UPDATE detective_fix_sessions SET verification_json = ?, updated_at = unixepoch() WHERE id = ?`,
  ).bind(JSON.stringify(verification), sessionId).run();

  if (resolvedIndices.length > 0) {
    await c.env.DB.batch(
      resolvedIndices.map(idx =>
        c.env.DB.prepare(
          `INSERT INTO detective_finding_states (investigation_id, finding_index, user_id, resolved, resolved_at, fix_session_id)
           VALUES (?, ?, ?, 1, unixepoch(), ?)
           ON CONFLICT (investigation_id, finding_index) DO UPDATE SET
             resolved = 1, resolved_at = unixepoch(), fix_session_id = excluded.fix_session_id`,
        ).bind(session.investigation_id, idx, user.id, sessionId),
      ),
    );
  }

  return c.json(await loadSessionPayload(c.env, user.id, sessionId));
});

export default detectiveFix;
