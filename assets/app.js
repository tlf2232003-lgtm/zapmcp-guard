(function (root) {
  'use strict';

  const PLANS = [
    {
      id: 'free',
      name: 'Free',
      tasksPerMonth: 100,
      annualMonthlyUsd: 0,
      priceLabel: '$0/mo'
    },
    {
      id: 'professional',
      name: 'Professional (750 tasks)',
      tasksPerMonth: 750,
      annualMonthlyUsd: 19.99,
      priceLabel: 'From $19.99/mo (billed annually)'
    },
    {
      id: 'team',
      name: 'Team (2,000 tasks)',
      tasksPerMonth: 2000,
      annualMonthlyUsd: 69,
      priceLabel: 'From $69/mo (billed annually)'
    }
  ];

  const FREE_BY_ZAPIER_RE = /\b(zapier\s+tables|tables\s+by\s+zapier|zapier\s+forms|forms\s+by\s+zapier|by\s+zapier\s*:\s*(tables|forms))\b/i;
  const FAILED_STATUS_RE = /\b(fail|failed|error|errored|timeout|timed_out|denied|rejected|unauthorized|4\d\d|5\d\d|halted)\b/i;
  const BATCH_RE = /\b(batch|bulk|multi[_ -]?record|line[_ -]?items?)\b/i;
  const AI_BY_ZAPIER_RE = /\b(ai\s+by\s+zapier|zapier\s+ai)\b/i;
  const LEAD_ROUTER_RE = /\b(lead\s+router)\b/i;

  function classifyCall(row, options) {
    const opts = options || {};
    const aiTasksPerCall = Math.max(1, Number(opts.aiTasksPerCall) || 2);
    const status = String(row.status || 'success').trim();
    const app = String(row.app || '').trim();
    const action = String(row.action || row.tool || '').trim();
    const client = String(row.client || 'Unknown MCP Client').trim();
    const ts = String(row.timestamp || '').trim();
    const combined = (app + ' ' + action + ' ' + String(row.notes || '')).trim();
    const explicitBatch = Boolean(row.isBatch) || BATCH_RE.test(combined);

    if (FAILED_STATUS_RE.test(status)) {
      return {
        timestamp: ts,
        client,
        app: app || 'Unknown',
        action: action || 'Unknown action',
        status,
        category: 'failed_free',
        tasks: 0,
        reason: 'Failed MCP tool calls do not consume tasks.'
      };
    }

    if (LEAD_ROUTER_RE.test(combined)) {
      return {
        timestamp: ts,
        client,
        app: app || 'Lead Router',
        action: action || 'Route Lead',
        status,
        category: 'custom_lead_router',
        tasks: 5,
        reason: 'Lead Router uses 5 tasks per routed lead (custom pricing; scheduled to shut down Jan 15, 2027).'
      };
    }

    if (AI_BY_ZAPIER_RE.test(combined)) {
      return {
        timestamp: ts,
        client,
        app: app || 'AI by Zapier',
        action: action || 'AI Action',
        status,
        category: 'custom_ai',
        tasks: aiTasksPerCall,
        reason: 'AI by Zapier has its own model-tiered task pricing and was excluded from the MCP free promo.'
      };
    }

    if (FREE_BY_ZAPIER_RE.test(combined)) {
      return {
        timestamp: ts,
        client,
        app: app || 'By Zapier',
        action: action || 'Tables/Forms Action',
        status,
        category: 'free_by_zapier',
        tasks: 0,
        reason: 'Free By Zapier apps (Tables, Forms) do not consume tasks.'
      };
    }

    if (explicitBatch) {
      return {
        timestamp: ts,
        client,
        app: app || 'Standard App',
        action: action || 'Batch Action',
        status,
        category: 'batch_single_task',
        tasks: 1,
        reason: 'Batch/bulk MCP call counts as 1 task total.'
      };
    }

    return {
      timestamp: ts,
      client,
      app: app || 'Standard App',
      action: action || 'Tool Call',
      status,
      category: 'standard_billable',
      tasks: 1,
      reason: 'Successful standard MCP tool call uses 1 task after Jan 5, 2027.'
    };
  }

  function parseCsvLine(line, delimiter) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  function parseInputLogs(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return [];

    // JSON array support
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.calls) ? parsed.calls : [parsed]);
        return arr.map((item) => ({
          timestamp: item.timestamp || item.time || item.date || '',
          client: item.client || item.source || item.mcp_client || 'MCP Client',
          app: item.app || item.integration || item.service || '',
          action: item.action || item.tool || item.tool_name || '',
          status: item.status || item.result || 'success',
          notes: item.notes || item.mode || ''
        }));
      } catch (_e) {
        // fall through to delimited parser
      }
    }

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return [];

    const first = lines[0];
    const delimiter = first.includes('\t') ? '\t' : ',';
    const headerCells = parseCsvLine(first, delimiter).map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, ''));
    const hasHeader = headerCells.some((h) => ['app', 'action', 'tool', 'toolname', 'status', 'client', 'timestamp'].includes(h));

    const startIdx = hasHeader ? 1 : 0;
    const colIdx = (names, fallback) => {
      if (!hasHeader) return fallback;
      for (const n of names) {
        const idx = headerCells.indexOf(n);
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const iTs = colIdx(['timestamp', 'time', 'date', 'createdat'], 0);
    const iClient = colIdx(['client', 'mcpclient', 'source', 'agent'], 1);
    const iApp = colIdx(['app', 'integration', 'service', 'provider'], 2);
    const iAction = colIdx(['action', 'tool', 'toolname', 'operation'], 3);
    const iStatus = colIdx(['status', 'result', 'state', 'outcome'], 4);
    const iNotes = colIdx(['notes', 'mode', 'type', 'details'], 5);

    const rows = [];
    for (let i = startIdx; i < lines.length; i++) {
      const cells = parseCsvLine(lines[i], delimiter);
      if (cells.length === 1 && !cells[0]) continue;
      if (cells.length < 3) {
        rows.push({
          timestamp: '',
          client: 'Pasted Log',
          app: '',
          action: cells[0] || '',
          status: cells[1] || 'success',
          notes: ''
        });
        continue;
      }
      rows.push({
        timestamp: iTs >= 0 ? (cells[iTs] || '') : '',
        client: iClient >= 0 ? (cells[iClient] || 'MCP Client') : 'MCP Client',
        app: iApp >= 0 ? (cells[iApp] || '') : '',
        action: iAction >= 0 ? (cells[iAction] || '') : '',
        status: iStatus >= 0 ? (cells[iStatus] || 'success') : 'success',
        notes: iNotes >= 0 ? (cells[iNotes] || '') : ''
      });
    }
    return rows;
  }

  function auditCalls(rawRows, params) {
    const p = params || {};
    const sampleDays = Math.max(1, Number(p.sampleDays) || 7);
    const existingZapTasks = Math.max(0, Number(p.existingZapTasks) || 0);
    const planLimit = Math.max(1, Number(p.planLimit) || 750);
    const aiTasksPerCall = Math.max(1, Number(p.aiTasksPerCall) || 2);

    const classified = rawRows.map((r) => classifyCall(r, { aiTasksPerCall }));
    const counts = {
      totalCalls: classified.length,
      standardBillable: 0,
      batchSingleTask: 0,
      failedFree: 0,
      freeByZapier: 0,
      customAi: 0,
      customLeadRouter: 0
    };

    let sampleTasks = 0;
    const byTool = {};
    const byClient = {};

    for (const c of classified) {
      sampleTasks += c.tasks;
      if (c.category === 'standard_billable') counts.standardBillable++;
      else if (c.category === 'batch_single_task') counts.batchSingleTask++;
      else if (c.category === 'failed_free') counts.failedFree++;
      else if (c.category === 'free_by_zapier') counts.freeByZapier++;
      else if (c.category === 'custom_ai') counts.customAi++;
      else if (c.category === 'custom_lead_router') counts.customLeadRouter++;

      const toolKey = (c.app + ' — ' + c.action).trim();
      if (!byTool[toolKey]) byTool[toolKey] = { key: toolKey, calls: 0, tasks: 0, category: c.category };
      byTool[toolKey].calls += 1;
      byTool[toolKey].tasks += c.tasks;

      if (!byClient[c.client]) byClient[c.client] = { client: c.client, calls: 0, tasks: 0 };
      byClient[c.client].calls += 1;
      byClient[c.client].tasks += c.tasks;
    }

    const monthlyFactor = 30 / sampleDays;
    const projectedMonthlyMcpTasks = Math.round(sampleTasks * monthlyFactor);
    const combinedMonthlyTasks = existingZapTasks + projectedMonthlyMcpTasks;
    const remainingTasks = planLimit - combinedMonthlyTasks;
    const utilizationPct = Math.round((combinedMonthlyTasks / planLimit) * 1000) / 10;
    const dailyCombined = combinedMonthlyTasks / 30;
    const daysToCap = dailyCombined > 0 ? Math.floor(planLimit / dailyCombined) : 999;

    const recommendedPlan = PLANS.find((pl) => pl.tasksPerMonth >= combinedMonthlyTasks) || {
      id: 'custom_higher',
      name: 'Higher Tier / Custom Task Allowance',
      tasksPerMonth: combinedMonthlyTasks,
      annualMonthlyUsd: null,
      priceLabel: 'Exceeds Team 2,000-task base tier (check Zapier Pricing for higher task tiers)'
    };

    const topTools = Object.values(byTool).sort((a, b) => b.tasks - a.tasks || b.calls - a.calls);
    const topClients = Object.values(byClient).sort((a, b) => b.tasks - a.tasks || b.calls - a.calls);

    return {
      sampleDays,
      existingZapTasks,
      planLimit,
      counts,
      sampleTasks,
      projectedMonthlyMcpTasks,
      combinedMonthlyTasks,
      remainingTasks,
      utilizationPct,
      daysToCap,
      overLimit: combinedMonthlyTasks > planLimit,
      hasLeadRouter: counts.customLeadRouter > 0,
      recommendedPlan,
      topTools,
      topClients,
      classified
    };
  }

  function estimateManual(input) {
    const standardMonthly = Math.max(0, Number(input.standardMonthly) || 0);
    const batchMonthly = Math.max(0, Number(input.batchMonthly) || 0);
    const failedMonthly = Math.max(0, Number(input.failedMonthly) || 0);
    const freeByZapierMonthly = Math.max(0, Number(input.freeByZapierMonthly) || 0);
    const aiMonthlyCalls = Math.max(0, Number(input.aiMonthlyCalls) || 0);
    const aiTasksPerCall = Math.max(1, Number(input.aiTasksPerCall) || 2);
    const existingZapTasks = Math.max(0, Number(input.existingZapTasks) || 0);
    const planLimit = Math.max(1, Number(input.planLimit) || 750);

    const mcpTasks = standardMonthly + batchMonthly + (aiMonthlyCalls * aiTasksPerCall);
    const nonBillableCalls = failedMonthly + freeByZapierMonthly;
    const totalCalls = standardMonthly + batchMonthly + failedMonthly + freeByZapierMonthly + aiMonthlyCalls;
    const combinedMonthlyTasks = existingZapTasks + mcpTasks;
    const overLimit = combinedMonthlyTasks > planLimit;
    const recommendedPlan = PLANS.find((pl) => pl.tasksPerMonth >= combinedMonthlyTasks) || {
      id: 'custom_higher',
      name: 'Higher Tier / Custom Task Allowance',
      tasksPerMonth: combinedMonthlyTasks,
      annualMonthlyUsd: null,
      priceLabel: 'Exceeds Team 2,000-task base tier'
    };

    return {
      totalCalls,
      mcpTasks,
      nonBillableCalls,
      combinedMonthlyTasks,
      remainingTasks: planLimit - combinedMonthlyTasks,
      overLimit,
      recommendedPlan
    };
  }

  const SAMPLE_CSV = [
    'timestamp,client,app,action,status,notes',
    '2026-12-20T09:12:00Z,Claude Desktop,Slack,Send Channel Message,success,standard',
    '2026-12-20T09:15:00Z,Claude Desktop,Gmail,Find Email,success,standard',
    '2026-12-20T09:18:00Z,Cursor IDE,Linear,Create Issue,success,standard',
    '2026-12-20T09:22:00Z,Cursor IDE,Slack,Send Channel Message,failed,rate_limit_429',
    '2026-12-20T10:01:00Z,Claude Desktop,Zapier Tables,Create Record,success,free_by_zapier',
    '2026-12-20T10:05:00Z,Claude Desktop,Zapier Forms,Get Submission,success,free_by_zapier',
    '2026-12-20T11:30:00Z,Ops Agent,Google Sheets,Batch Create Rows,success,batch',
    '2026-12-20T12:10:00Z,Ops Agent,HubSpot,Update Contact,success,standard',
    '2026-12-20T13:45:00Z,Ops Agent,HubSpot,Update Contact,error,auth_error',
    '2026-12-20T14:20:00Z,Research Bot,AI by Zapier,Analyze Prompt,success,custom_ai',
    '2026-12-20T15:00:00Z,Sales Bot,Lead Router,Route Inbound Lead,success,legacy_router',
    '2026-12-21T08:40:00Z,Claude Desktop,Notion,Append Page Block,success,standard',
    '2026-12-21T09:05:00Z,Claude Desktop,Slack,Send Channel Message,success,standard',
    '2026-12-21T11:15:00Z,Cursor IDE,GitHub,Create Comment,success,standard',
    '2026-12-22T10:00:00Z,Ops Agent,Google Sheets,Batch Update Rows,success,batch',
    '2026-12-23T16:30:00Z,Claude Desktop,Gmail,Create Draft,success,standard'
  ].join('\n');

  const api = {
    PLANS,
    classifyCall,
    parseInputLogs,
    auditCalls,
    estimateManual,
    SAMPLE_CSV
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ZapMCPGuard = api;
  }

  if (typeof document === 'undefined') return;

  function isProUnlocked() {
    const cfg = root.ZAPMCP_CONFIG || {};
    if (cfg.proPreunlocked) return true;
    try {
      return localStorage.getItem('zapmcpguard_pro_unlocked') === '1';
    } catch (_e) {
      return false;
    }
  }

  function validateUnlockCode(code) {
    const prefix = (root.ZAPMCP_CONFIG && root.ZAPMCP_CONFIG.unlockPrefix) || 'ZAPMCP-PRO-';
    const clean = String(code || '').trim().toUpperCase();
    return clean.startsWith(prefix) && clean.length >= prefix.length + 4;
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pillForCategory(cat) {
    if (cat === 'standard_billable') return '<span class="pill billable">1 task (Standard)</span>';
    if (cat === 'batch_single_task') return '<span class="pill batch">1 task (Batch)</span>';
    if (cat === 'failed_free') return '<span class="pill free">0 tasks (Failed)</span>';
    if (cat === 'free_by_zapier') return '<span class="pill free">0 tasks (By Zapier)</span>';
    if (cat === 'custom_ai') return '<span class="pill custom">Custom (AI by Zapier)</span>';
    if (cat === 'custom_lead_router') return '<span class="pill custom">5 tasks (Lead Router — sunsets Jan 15)</span>';
    return '<span class="pill">' + escapeHtml(cat) + '</span>';
  }

  let latestAudit = null;

  function renderAudit() {
    const logInput = document.getElementById('logInput').value;
    const sampleDays = Number(document.getElementById('sampleDays').value) || 7;
    const existingZapTasks = Number(document.getElementById('existingZapTasks').value) || 0;
    const planSelect = document.getElementById('planSelect').value;
    const customLimit = Number(document.getElementById('customPlanLimit').value) || 750;
    const aiTasksPerCall = Number(document.getElementById('aiTasksPerCall').value) || 2;

    const planLimit = planSelect === 'custom' ? customLimit : Number(planSelect);
    const rows = parseInputLogs(logInput);
    const res = auditCalls(rows, { sampleDays, existingZapTasks, planLimit, aiTasksPerCall });
    latestAudit = res;

    document.getElementById('kpiMcpMonthly').textContent = res.projectedMonthlyMcpTasks.toLocaleString();
    document.getElementById('kpiMcpSub').textContent =
      res.sampleTasks + ' tasks in ' + res.sampleDays + 'd sample (' + res.counts.totalCalls + ' calls)';

    const combEl = document.getElementById('kpiCombined');
    combEl.textContent = res.combinedMonthlyTasks.toLocaleString();
    combEl.className = 'val ' + (res.overLimit ? 'danger' : (res.utilizationPct >= 80 ? 'warn' : 'ok'));
    document.getElementById('kpiCombinedSub').textContent =
      res.utilizationPct + '% of ' + res.planLimit.toLocaleString() + '-task limit';

    const remEl = document.getElementById('kpiRemaining');
    remEl.textContent = (res.remainingTasks >= 0 ? '+' : '') + res.remainingTasks.toLocaleString();
    remEl.className = 'val ' + (res.remainingTasks < 0 ? 'danger' : 'ok');
    document.getElementById('kpiRemainingSub').textContent =
      res.overLimit ? ('Hits cap around day ' + Math.max(1, res.daysToCap)) : 'Fits inside current allowance';

    document.getElementById('kpiZeroTask').textContent = (res.counts.failedFree + res.counts.freeByZapier).toLocaleString();
    document.getElementById('kpiZeroSub').textContent =
      res.counts.failedFree + ' failed + ' + res.counts.freeByZapier + ' Tables/Forms';

    const banner = document.getElementById('verdictBanner');
    if (res.counts.totalCalls === 0) {
      banner.className = 'alert';
      banner.innerHTML = 'Paste Zapier MCP History CSV/JSON above or click <strong>Load Demo Log</strong> to classify billable vs. 0-task calls.';
    } else if (res.overLimit) {
      banner.className = 'alert danger';
      banner.innerHTML =
        '<strong>Projected Over-Limit after Jan 5, 2027:</strong> Combined monthly usage (' +
        res.combinedMonthlyTasks.toLocaleString() + ' tasks) exceeds your ' +
        res.planLimit.toLocaleString() + '-task allowance by ' +
        Math.abs(res.remainingTasks).toLocaleString() + ' tasks. Minimum matching base tier: <strong>' +
        escapeHtml(res.recommendedPlan.name) + '</strong> (' + escapeHtml(res.recommendedPlan.priceLabel) + ').';
    } else {
      banner.className = 'alert ok';
      banner.innerHTML =
        '<strong>Within Plan Allowance:</strong> Combined monthly usage (' +
        res.combinedMonthlyTasks.toLocaleString() + ' tasks) stays inside your ' +
        res.planLimit.toLocaleString() + '-task limit with ' +
        res.remainingTasks.toLocaleString() + ' tasks of headroom. Remember: MCP uses your existing Zapier task pool (no separate MCP bill).';
    }

    const lrWarn = document.getElementById('leadRouterNotice');
    if (res.hasLeadRouter) {
      lrWarn.style.display = 'block';
      lrWarn.innerHTML =
        '<strong>Lead Router Detected (' + res.counts.customLeadRouter + ' calls, 5 tasks/lead):</strong> ' +
        'Lead Router uses custom pricing (5 tasks per routed lead) and is scheduled to <strong>shut down on January 15, 2027</strong>. Plan a replacement workflow before that date.';
    } else {
      lrWarn.style.display = 'none';
    }

    const toolBody = document.getElementById('topToolsBody');
    toolBody.innerHTML = res.topTools.slice(0, 10).map((t) =>
      '<tr><td>' + escapeHtml(t.key) + '</td><td>' + t.calls + '</td><td class="mono">' +
      t.tasks + '</td><td class="mono">' + Math.round(t.tasks * (30 / res.sampleDays)) +
      '</td><td>' + pillForCategory(t.category) + '</td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No calls parsed yet.</td></tr>';

    const detailBody = document.getElementById('classifiedBody');
    detailBody.innerHTML = res.classified.slice(0, 50).map((c) =>
      '<tr><td class="mono">' + escapeHtml(c.timestamp || '—') + '</td><td>' +
      escapeHtml(c.client) + '</td><td>' + escapeHtml(c.app + ' · ' + c.action) +
      '</td><td>' + escapeHtml(c.status) + '</td><td>' + pillForCategory(c.category) +
      '</td><td class="mono">' + c.tasks + '</td></tr>'
    ).join('') || '<tr><td colspan="6" class="muted">No rows parsed yet.</td></tr>';
  }

  function renderManual() {
    const res = estimateManual({
      standardMonthly: document.getElementById('mStandard').value,
      batchMonthly: document.getElementById('mBatch').value,
      failedMonthly: document.getElementById('mFailed').value,
      freeByZapierMonthly: document.getElementById('mFreeBy').value,
      aiMonthlyCalls: document.getElementById('mAiCalls').value,
      aiTasksPerCall: document.getElementById('mAiPerCall').value,
      existingZapTasks: document.getElementById('mExisting').value,
      planLimit: document.getElementById('mPlanLimit').value
    });
    const out = document.getElementById('manualResult');
    out.className = 'alert ' + (res.overLimit ? 'danger' : 'ok');
    out.innerHTML =
      '<strong>Projected MCP Tasks/mo:</strong> ' + res.mcpTasks.toLocaleString() +
      ' (excluding ' + res.nonBillableCalls.toLocaleString() + ' zero-task failed &amp; Tables/Forms calls) · ' +
      '<strong>Combined Total:</strong> ' + res.combinedMonthlyTasks.toLocaleString() + ' tasks/mo · ' +
      '<strong>Status:</strong> ' + (res.overLimit
        ? ('Over limit by ' + Math.abs(res.remainingTasks).toLocaleString() + ' tasks — check ' + escapeHtml(res.recommendedPlan.name))
        : (res.remainingTasks.toLocaleString() + ' tasks remaining'));
  }

  function updateProUi() {
    const unlocked = isProUnlocked();
    const badge = document.getElementById('proStatusBadge');
    const btns = ['btnExportCsv', 'btnExportMd', 'btnExportIcs'];
    if (unlocked) {
      badge.textContent = 'Pro Unlocked';
      badge.className = 'badge ok';
      btns.forEach((id) => { document.getElementById(id).disabled = false; });
    } else {
      badge.textContent = 'Free Mode (Preview)';
      badge.className = 'badge accent';
      btns.forEach((id) => { document.getElementById(id).disabled = true; });
    }
  }

  function buildAuditCsv(res) {
    const header = 'timestamp,client,app,action,status,category,tasks,reason\n';
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = res.classified.map((c) =>
      [c.timestamp, c.client, c.app, c.action, c.status, c.category, c.tasks, c.reason].map(esc).join(',')
    );
    return header + lines.join('\n') + '\n';
  }

  function buildMarkdownBrief(res) {
    const topLines = res.topTools.slice(0, 8).map((t) =>
      '- **' + t.key + '**: ' + t.calls + ' calls in sample (' + t.tasks + ' tasks; ~' +
      Math.round(t.tasks * (30 / res.sampleDays)) + ' tasks/mo)'
    ).join('\n');
    return [
      '# Zapier MCP Post-Jan-5 Task Budget Audit Brief',
      '',
      '- **Official Free Period End**: January 5, 2027 (third-party summaries report 12:00 PM ET / 17:00 UTC)',
      '- **Billing Model**: 1 task per successful standard MCP tool call, drawn from existing Zapier plan allowance (no separate MCP bill).',
      '- **Non-Billable Calls**: Failed calls (0 tasks) and free By Zapier apps such as Tables & Forms (0 tasks). Batch/bulk calls count as 1 task.',
      '',
      '## Audit Summary',
      '- Sample window: ' + res.sampleDays + ' days (' + res.counts.totalCalls + ' total calls)',
      '- Projected monthly MCP tasks: **' + res.projectedMonthlyMcpTasks.toLocaleString() + '**',
      '- Existing monthly Zap tasks: **' + res.existingZapTasks.toLocaleString() + '**',
      '- Combined monthly task demand: **' + res.combinedMonthlyTasks.toLocaleString() + '** vs. ' + res.planLimit.toLocaleString() + ' plan limit (' + res.utilizationPct + '%)',
      '- Minimum matching base plan: **' + res.recommendedPlan.name + '** (' + res.recommendedPlan.priceLabel + ')',
      '',
      '## Top Task-Consuming MCP Tools',
      topLines || '- None',
      '',
      '## Action Checklist',
      '1. Consolidate high-frequency single-record MCP writes into batch/bulk calls where supported (1 task per batch).',
      '2. Shift simple structured storage to Zapier Tables / Forms where appropriate (0 tasks).',
      '3. Review AI by Zapier model tiers separately (excluded from MCP free promo).',
      '4. If Lead Router is in use (5 tasks/routed lead), migrate off it before its January 15, 2027 shutdown.'
    ].join('\n') + '\n';
  }

  function buildCutoverIcs() {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//ZapMCPGuard//Offline Calendar//EN',
      'BEGIN:VEVENT',
      'UID:zapmcp-20270105@zapmcpguard.local',
      'DTSTAMP:20261227T000000Z',
      'DTSTART:20270105T170000Z',
      'DTEND:20270105T180000Z',
      'SUMMARY:Zapier MCP Free Promo Ends (1 Task per Successful Tool Call Begins)',
      'DESCRIPTION:Zapier MCP tool calls are free through Jan 5 2027 (third-party summaries cite 12:00 PM ET / 17:00 UTC). Afterwards successful calls use 1 task from your existing Zapier plan allowance.',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:zapmcp-leadrouter-20270115@zapmcpguard.local',
      'DTSTAMP:20261227T000000Z',
      'DTSTART;VALUE=DATE:20270115',
      'DTEND;VALUE=DATE:20270116',
      'SUMMARY:Zapier Lead Router Scheduled Shutdown',
      'DESCRIPTION:Zapier Lead Router (5 tasks per routed lead) is scheduled to shut down on Jan 15 2027.',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n') + '\r\n';
  }

  document.addEventListener('DOMContentLoaded', function () {
    const cfg = root.ZAPMCP_CONFIG || {};
    const priceSpans = document.querySelectorAll('.js-price');
    priceSpans.forEach((el) => { el.textContent = '$' + (cfg.priceUsd || 19); });
    const checkoutLink = document.getElementById('proCheckoutLink');
    if (checkoutLink && cfg.checkoutUrl) checkoutLink.href = cfg.checkoutUrl;

    document.getElementById('btnLoadDemo').addEventListener('click', function () {
      document.getElementById('logInput').value = SAMPLE_CSV;
      renderAudit();
    });
    document.getElementById('btnClearLog').addEventListener('click', function () {
      document.getElementById('logInput').value = '';
      renderAudit();
    });
    document.getElementById('csvFile').addEventListener('change', function (ev) {
      const f = ev.target.files && ev.target.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = function () {
        document.getElementById('logInput').value = String(reader.result || '');
        renderAudit();
      };
      reader.readAsText(f);
    });

    ['logInput', 'sampleDays', 'existingZapTasks', 'planSelect', 'customPlanLimit', 'aiTasksPerCall'].forEach((id) => {
      document.getElementById(id).addEventListener('input', renderAudit);
      document.getElementById(id).addEventListener('change', function () {
        document.getElementById('customLimitWrap').style.display =
          document.getElementById('planSelect').value === 'custom' ? 'block' : 'none';
        renderAudit();
      });
    });

    ['mStandard', 'mBatch', 'mFailed', 'mFreeBy', 'mAiCalls', 'mAiPerCall', 'mExisting', 'mPlanLimit'].forEach((id) => {
      document.getElementById(id).addEventListener('input', renderManual);
    });

    document.getElementById('btnUnlock').addEventListener('click', function () {
      const code = document.getElementById('unlockCode').value;
      const msg = document.getElementById('unlockMsg');
      if (validateUnlockCode(code)) {
        try { localStorage.setItem('zapmcpguard_pro_unlocked', '1'); } catch (_e) {}
        msg.textContent = 'Unlocked! All Pro offline exports are active.';
        msg.style.color = '#86efac';
        updateProUi();
      } else {
        msg.textContent = 'Invalid code format. Expected ' + ((cfg.unlockPrefix) || 'ZAPMCP-PRO-') + 'XXXX.';
        msg.style.color = '#fca5a5';
      }
    });

    document.getElementById('btnExportCsv').addEventListener('click', function () {
      if (!isProUnlocked() || !latestAudit) return;
      downloadFile('zapmcp-classified-audit.csv', buildAuditCsv(latestAudit), 'text/csv;charset=utf-8');
    });
    document.getElementById('btnExportMd').addEventListener('click', function () {
      if (!isProUnlocked() || !latestAudit) return;
      downloadFile('zapmcp-task-budget-brief.md', buildMarkdownBrief(latestAudit), 'text/markdown;charset=utf-8');
    });
    document.getElementById('btnExportIcs').addEventListener('click', function () {
      if (!isProUnlocked()) return;
      downloadFile('zapmcp-cutover-deadlines.ics', buildCutoverIcs(), 'text/calendar;charset=utf-8');
    });

    document.getElementById('logInput').value = SAMPLE_CSV;
    updateProUi();
    renderAudit();
    renderManual();
  });
})(typeof window !== 'undefined' ? window : globalThis);
