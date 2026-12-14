#!/usr/bin/env node
/**
 * api-generator chat sidecar  (installed into <your-repo>/.api-chat/)
 *
 * A self-contained AI assistant that knows the APIs generated into this repo.
 * Zero npm dependencies — needs only Node 18+, so it works next to Java,
 * Python, .NET or Node projects.
 *
 *   node .api-chat/server.js            -> http://localhost:<port>/
 *
 * Config:  .api-chat/config.json   (target, commands, definitions, port)
 * Secrets: .api-chat/.env          (GEMINI_API_KEY or LLM_API_KEY, LLM_BASE_URL, LLM_MODEL)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const SIDECAR_DIR = __dirname;
const CONFIG = JSON.parse(fs.readFileSync(path.join(SIDECAR_DIR, 'config.json'), 'utf8'));
const ROOT = path.resolve(SIDECAR_DIR, CONFIG.projectRoot || '..');

// ── .env loader (no dotenv dependency) ───────────────────────────────────────
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const val = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
}
loadEnv(path.join(SIDECAR_DIR, '.env'));

const PORT = Number(process.env.CHAT_PORT || CONFIG.port || 3100);
const LLM_BASE_URL = (
  process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/'
).replace(/\/+$/, '');
const LLM_API_KEY = process.env.GEMINI_API_KEY || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '';
const MODEL = process.env.LLM_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const MAX_TOKENS = 8192;
const MAX_TOOL_ITERATIONS = 30;
const MAX_HISTORY = 80;

const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', '.api-chat', 'dist', 'build', 'target', 'bin', 'obj', 'out',
  'coverage', '.idea', '.vscode', '.gradle', '.mvn', '.venv', 'venv', '__pycache__',
  '.pytest_cache', 'vendor', '.next', '.claude',
]);
const BLOCKED_NAMES = new Set([
  '.env', '.env.local', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock',
]);
const COMMANDS = Object.assign({ test: '', testFilter: '', build: '' }, CONFIG.commands || {});

// ── path safety ──────────────────────────────────────────────────────────────
function safePath(rel, { forWrite = false } = {}) {
  const abs = path.resolve(ROOT, String(rel || '.'));
  const relToRoot = path.relative(ROOT, abs);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error('Access denied: path is outside the project root');
  }
  const parts = relToRoot.split(path.sep).filter(Boolean);
  if (forWrite) {
    if (!parts.length) throw new Error('Cannot write to the project root itself');
    if (parts.some((p) => EXCLUDED_DIRS.has(p))) {
      throw new Error(`Writes are not allowed inside: ${[...EXCLUDED_DIRS].join(', ')}`);
    }
    if (BLOCKED_NAMES.has(path.basename(abs)) || path.basename(abs).startsWith('.env')) {
      throw new Error('This file cannot be modified');
    }
  }
  return abs;
}
const rel = (abs) => path.relative(ROOT, abs).replace(/\\/g, '/');

function isTextFile(file) {
  try {
    if (fs.statSync(file).size > 1024 * 1024) return false;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    return !buf.subarray(0, n).includes(0);
  } catch {
    return false;
  }
}

function walk(dir, depth, maxDepth, visit) {
  if (depth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (EXCLUDED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    visit(full, e.isDirectory());
    if (e.isDirectory()) walk(full, depth + 1, maxDepth, visit);
  }
}

// ── tools ────────────────────────────────────────────────────────────────────
const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const TOOLS = [
  fn('list_api_definitions',
    'List the API definitions (.api.json) that were used to generate code in this repo, with their routes.'),
  fn('read_file', 'Read a file (path relative to the project root). Lines are numbered.', {
    path: { type: 'string' },
    start_line: { type: 'number', description: 'Optional 1-based first line.' },
    end_line: { type: 'number', description: 'Optional 1-based last line.' },
  }, ['path']),
  fn('list_files', 'List files/directories under a path.', {
    directory: { type: 'string', description: 'Relative to project root; "." for root.' },
    recursive: { type: 'boolean', description: 'Recurse up to depth 4. Default false.' },
  }, ['directory']),
  fn('search_code', 'Case-insensitive text/regex search across the project. Returns file:line: text.', {
    pattern: { type: 'string' },
    extension: { type: 'string', description: 'Optional extension filter, e.g. ".java".' },
    directory: { type: 'string', description: 'Optional subdirectory. Default ".".' },
  }, ['pattern']),
  fn('write_file',
    'Create or overwrite a file (e.g. to add business logic to a generated service or to add tests). Read it first and keep existing code. Never weaken a failing test; fix the code. Previous version is backed up to .api-chat/backups.', {
      path: { type: 'string' },
      content: { type: 'string', description: 'Complete new file content.' },
    }, ['path', 'content']),
  fn('run_tests', `Run the project's tests (${COMMANDS.test || 'not configured'}). Optional filter narrows the run.`, {
    filter: { type: 'string', description: 'Optional test/class/name filter.' },
  }),
  fn('check_build', `Compile/build the project to find errors (${COMMANDS.build || 'not configured'}).`),
];

function runCommand(cmd, timeoutMs) {
  const r = spawnSync(cmd, { cwd: ROOT, encoding: 'utf8', shell: true, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
  const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
  if (r.error) return { ok: false, out: `Command did not complete: ${r.error.message}\n${out.slice(-3000)}` };
  return { ok: r.status === 0, out };
}

function summarizeDefinitions() {
  const dir = path.join(SIDECAR_DIR, 'definitions');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.api.json')).map((f) => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const routes = (d.routes || []).map((r) =>
        `  - ${String(r.method).toUpperCase()} /${d.baseRoute}${r.path ? '/' + r.path : ''}  ${r.actionName}()` +
        (r.requestDto ? `  body: ${r.requestDto.name}(${(r.requestDto.properties || []).map((p) => p.name + (p.required ? '' : '?')).join(', ')})` : '') +
        (r.summary ? `  — ${r.summary}` : ''));
      return `${d.featureName} [${d.target || 'nestjs'}/${d.protocol || 'rest'}] service=${d.serviceClassName} controller=${d.controllerClassName}\n${routes.join('\n')}`;
    } catch {
      return `${f} (unreadable)`;
    }
  });
}

function execTool(name, input) {
  try {
    switch (name) {
      case 'list_api_definitions': {
        const s = summarizeDefinitions();
        return s.length ? s.join('\n\n') : '(no API definitions recorded in .api-chat/definitions)';
      }
      case 'read_file': {
        const abs = safePath(input.path);
        if (!fs.existsSync(abs)) return `File not found: ${input.path}`;
        if (fs.statSync(abs).isDirectory()) return `${input.path} is a directory`;
        if (!isTextFile(abs)) return `${input.path} is binary or too large to read`;
        const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(input.start_line) || 1);
        const end = Math.min(lines.length, Number(input.end_line) || start + 399);
        const body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
        return (body || '(empty file)') + (end < lines.length ? `\n[... ${lines.length - end} more lines; use start_line/end_line]` : '');
      }
      case 'list_files': {
        const abs = safePath(input.directory || '.');
        if (!fs.existsSync(abs)) return `Directory not found: ${input.directory}`;
        const out = [];
        walk(abs, 0, input.recursive ? 4 : 0, (full, isDir) => out.push(rel(full) + (isDir ? '/' : '')));
        return out.length ? out.slice(0, 500).join('\n') : '(empty directory)';
      }
      case 'search_code': {
        let re;
        try { re = new RegExp(String(input.pattern), 'i'); }
        catch { re = new RegExp(String(input.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
        const ext = input.extension ? String(input.extension) : '';
        const results = [];
        walk(safePath(input.directory || '.'), 0, 12, (full, isDir) => {
          if (isDir || results.length > 200) return;
          if (ext && !full.endsWith(ext)) return;
          if (!isTextFile(full)) return;
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length && results.length <= 200; i++) {
            if (re.test(lines[i])) results.push(`${rel(full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        });
        if (!results.length) return 'No matches found';
        return results.slice(0, 100).join('\n') + (results.length > 100 ? '\n... (more matches truncated)' : '');
      }
      case 'write_file': {
        const abs = safePath(input.path, { forWrite: true });
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const existed = fs.existsSync(abs);
        if (existed) {
          const bak = path.join(SIDECAR_DIR, 'backups', String(Date.now()), rel(abs));
          fs.mkdirSync(path.dirname(bak), { recursive: true });
          fs.copyFileSync(abs, bak);
        }
        fs.writeFileSync(abs, String(input.content ?? ''), 'utf8');
        return `✓ ${existed ? 'Updated' : 'Created'} ${rel(abs)}`;
      }
      case 'run_tests': {
        if (!COMMANDS.test) return 'No test command configured in .api-chat/config.json (commands.test)';
        let cmd = COMMANDS.test;
        if (input.filter) {
          const f = String(input.filter);
          if (!/^[\w.\-*:#\/ ]+$/.test(f)) return 'Invalid filter: only letters, digits and . _ - * : # / are allowed';
          if (COMMANDS.testFilter) cmd += ' ' + COMMANDS.testFilter.replace('{filter}', f);
        }
        const r = runCommand(cmd, 300000);
        return `${r.ok ? 'TESTS PASSED' : 'TESTS FAILED'}  (${cmd})\n${r.out.slice(-5000)}`;
      }
      case 'check_build': {
        if (!COMMANDS.build) return 'No build command configured in .api-chat/config.json (commands.build)';
        const r = runCommand(COMMANDS.build, 300000);
        return `${r.ok ? 'BUILD OK' : 'BUILD FAILED'}  (${COMMANDS.build})\n${r.out.slice(-5000) || '(no output)'}`;
      }
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `Tool execution error: ${e.message}`;
  }
}

// ── system prompt ────────────────────────────────────────────────────────────
function buildSystemPrompt() {
  const tree = [];
  walk(ROOT, 0, 3, (full, isDir) => { if (tree.length < 150) tree.push(rel(full) + (isDir ? '/' : '')); });
  const defs = summarizeDefinitions();
  return `You are an AI pair-programmer embedded in the project "${CONFIG.projectName || path.basename(ROOT)}".
APIs in this project were scaffolded by the api-generator tool: the boilerplate (controllers, DTOs, service stubs, test stubs) is generated from .api.json definitions, and YOUR job is to help developers add the BUSINESS LOGIC and tests.

Project root: ${ROOT}
Language/framework: ${CONFIG.language || CONFIG.target} (target: ${CONFIG.target}, protocol: ${CONFIG.protocol || 'rest'}, tests: ${CONFIG.testFramework || 'default'})
Test command:  ${COMMANDS.test || '(none)'}
Build command: ${COMMANDS.build || '(none)'}

Generated APIs:
${defs.length ? defs.join('\n\n') : '(none recorded)'}

Project tree (depth 3):
${tree.join('\n')}

How to work:
- Always inspect the code with tools (search_code, read_file) before answering; never guess file contents.
- Generated service methods are stubs/TODOs. To implement business logic: find the service class, read it, then write_file the full updated file, keeping all existing code, imports, annotations and the public method signatures that the controller calls.
- Follow the conventions of the language and of the surrounding code (DI style, naming, error handling, validation).
- After changing code run check_build, then run_tests. Add or extend tests for new logic. Never delete or weaken a test to make it pass. Retry fixes at most 3 times per problem, then report honestly.
- Only edit files that belong to the task. If you spot problems in unrelated code, report them with file:line instead of changing them. Never touch .env or lock files.
- Cite file paths and line numbers. Use fenced code blocks with a language tag. Be concise.
- If the user's requirement is ambiguous (business rules, validation limits, error cases), ask a short clarifying question before coding.`;
}

// ── LLM loop ─────────────────────────────────────────────────────────────────
const sessions = new Map();

async function callLLM(messages) {
  const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LLM_API_KEY}` },
    body: JSON.stringify({ model: MODEL, max_tokens: MAX_TOKENS, messages, tools: TOOLS, tool_choice: 'auto' }),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function* chat(sessionId, userMessage) {
  let history = sessions.get(sessionId) || [];
  history.push({ role: 'user', content: userMessage });
  yield { type: 'thinking', message: 'Analyzing...' };

  if (!LLM_API_KEY) {
    yield { type: 'error', message: 'No API key. Set GEMINI_API_KEY (or LLM_API_KEY) in .api-chat/.env and restart.' };
    yield { type: 'done' };
    return;
  }

  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    // Keep history bounded; always start on a user turn so tool_call/tool pairs stay intact.
    if (history.length > MAX_HISTORY) {
      history = history.slice(-MAX_HISTORY);
      while (history.length && history[0].role !== 'user') history.shift();
    }
    let data;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          data = await callLLM([{ role: 'system', content: buildSystemPrompt() }, ...history]);
          break;
        } catch (e) {
          const retryable = e.status === 429 || e.status >= 500;
          if (!retryable || attempt >= 4) throw e;
          const wait = 5000 * 2 ** attempt;
          yield { type: 'thinking', message: `Rate limited, retrying in ${wait / 1000}s...` };
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    } catch (e) {
      yield { type: 'error', message: `LLM request failed (${MODEL} @ ${LLM_BASE_URL}): ${e.message}` };
      yield { type: 'done' };
      return;
    }

    const message = data.choices && data.choices[0] && data.choices[0].message;
    if (!message) {
      yield { type: 'error', message: 'LLM returned no message' };
      break;
    }
    history.push(message);

    if (message.tool_calls && message.tool_calls.length) {
      for (const call of message.tool_calls) {
        let input = {};
        try { input = JSON.parse(call.function.arguments || '{}'); } catch { /* keep {} */ }
        yield { type: 'tool_call', tool: call.function.name, input };
        const result = execTool(call.function.name, input);
        yield { type: 'tool_result', tool: call.function.name, result: result.slice(0, 3000) };
        history.push({ role: 'tool', tool_call_id: call.id, content: result });
      }
    } else {
      if (message.content) yield { type: 'text', content: message.content };
      break;
    }
  }
  sessions.set(sessionId, history);
  yield { type: 'done' };
}

// ── HTTP server (same routes as the api-generator chat agent, so chat.html works unchanged) ──
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  // Same-origin only: reject browser requests coming from other sites.
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Forbidden origin' });

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && (p === '/' || p === '/api/chat-agent/ui')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(SIDECAR_DIR, 'chat.html')));
    }
    if (req.method === 'GET' && p === '/api/chat-agent/sessions') {
      return json(res, 200, { sessions: [...sessions.keys()] });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/chat-agent/chat/')) {
      sessions.delete(decodeURIComponent(p.split('/').pop()));
      return json(res, 200, { message: 'Session cleared' });
    }
    if (req.method === 'POST' && p === '/api/chat-agent/chat') {
      const { sessionId, message } = JSON.parse((await readBody(req)) || '{}');
      if (typeof sessionId !== 'string' || typeof message !== 'string' || !message.trim()) {
        return json(res, 400, { error: 'sessionId and message are required strings' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      try {
        for await (const ev of chat(sessionId, message)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      } catch (e) {
        res.write(`data: ${JSON.stringify({ type: 'error', message: e.message })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
      }
      return res.end();
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`api-generator chat  ·  project: ${ROOT}`);
  console.log(`Model: ${MODEL}  ·  ${CONFIG.target}/${CONFIG.protocol || 'rest'}`);
  console.log(`Open  http://localhost:${PORT}/`);
  if (!LLM_API_KEY) console.warn('⚠  No API key found — set GEMINI_API_KEY in .api-chat/.env');
});
