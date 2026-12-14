import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

/**
 * "Junior developer" tools: generate an API with the (free) template script,
 * edit code, start/stop the generated app, call it, and open it in a browser.
 * Generation is deterministic and costs no tokens; the LLM is only used for
 * business logic, tests and debugging.
 */

const ROOT = process.cwd();
const DEFINITIONS_DIR = path.join(ROOT, 'src', 'api-definitions');
const APP_PORT = Number(process.env.AGENT_APP_PORT ?? 4000);
const APP_URL = `http://localhost:${APP_PORT}`;
const WRITABLE_ROOTS = ['src', 'scripts', 'public'];
const BLOCKED_NAMES = new Set(['.env', '.env.local', 'package-lock.json']);

function resolveWritable(rel: string): string {
  const abs = path.resolve(ROOT, rel);
  const relToRoot = path.relative(ROOT, abs).replace(/\\/g, '/');
  const top = relToRoot.split('/')[0];
  if (relToRoot.startsWith('..') || !WRITABLE_ROOTS.includes(top)) {
    throw new Error(`Writes are only allowed under: ${WRITABLE_ROOTS.join(', ')}`);
  }
  if (BLOCKED_NAMES.has(path.basename(abs))) throw new Error('This file cannot be modified');
  return abs;
}

let appProcess: ChildProcess | null = null;
let appLogs: string[] = [];

function pushLog(chunk: Buffer) {
  appLogs.push(...chunk.toString().split(/\r?\n/).filter(Boolean));
  if (appLogs.length > 200) appLogs = appLogs.slice(-200);
}

function httpRequest(
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
      return reject(new Error('Only localhost URLs are allowed'));
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
        timeout: 10000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForApp(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (appProcess?.exitCode !== null && appProcess?.exitCode !== undefined) return false;
    try {
      await httpRequest('GET', `${APP_URL}/api-docs`);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 750));
    }
  }
  return false;
}

function killTree(proc: ChildProcess) {
  if (!proc.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
  } else {
    proc.kill('SIGTERM');
  }
}

// Make sure a spawned app never outlives the chat server.
process.on('exit', () => appProcess && killTree(appProcess));

export const devToolDefinitions = [
  {
    type: 'function' as const,
    function: {
      name: 'list_api_definitions',
      description: 'List the .api.json definition files in src/api-definitions.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'write_api_definition',
      description:
        'Create or overwrite an API definition file (src/api-definitions/<name>.api.json). Use src/api-definitions/test.api.json (via read_file) as the schema example. Required keys: featureName, baseRoute, moduleClassName, controllerClassName, serviceClassName, routes[].',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'File name without extension, e.g. "orders"' },
          definition_json: { type: 'string', description: 'The full definition as a JSON string' },
        },
        required: ['name', 'definition_json'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'generate_api',
      description:
        'Generate the API code (module, controller, service, DTOs, specs) from a definition file using the template script. Deterministic and free — never write boilerplate by hand. Wires the module into src/app.module.ts.',
      parameters: {
        type: 'object',
        properties: {
          definition: { type: 'string', description: 'Definition name, e.g. "orders"' },
        },
        required: ['definition'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'write_file',
      description:
        'Create or overwrite a file under src/, scripts/ or public/. Use this to add business logic to generated services and to write/extend tests. Read the file first and keep all existing code and assertions unless asked otherwise. Never weaken a failing test to make it pass.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to project root' },
          content: { type: 'string', description: 'Complete new file content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'start_app',
      description: `Start the application on port ${APP_PORT} (background process) and wait until it responds. Restarts it if already running, so code changes are picked up. Returns startup logs on failure.`,
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'stop_app',
      description: 'Stop the application started by start_app.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'app_logs',
      description: 'Show the most recent log lines of the running application.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'call_api',
      description: `Send an HTTP request to the running app (${APP_URL}). Path is relative to /api, e.g. "/orders" or "/orders/create".`,
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: { type: 'string' },
          body_json: { type: 'string', description: 'JSON request body as a string. Optional.' },
        },
        required: ['method', 'path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'open_browser',
      description: `Open a localhost URL in the user's browser, e.g. ${APP_URL}/api-docs (Swagger UI).`,
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
];

export const DEV_TOOL_NAMES = new Set(devToolDefinitions.map((t) => t.function.name));

export async function executeDevTool(name: string, input: Record<string, unknown>): Promise<string> {
  try {
    switch (name) {
      case 'list_api_definitions': {
        if (!fs.existsSync(DEFINITIONS_DIR)) return '(no definitions directory)';
        return fs.readdirSync(DEFINITIONS_DIR).filter((f) => f.endsWith('.api.json')).join('\n');
      }

      case 'write_api_definition': {
        const base = String(input.name ?? '').replace(/\.api\.json$/, '');
        if (!/^[a-z0-9][a-z0-9-_]*$/i.test(base)) return 'Invalid name: use letters, digits, - or _';
        let def: any;
        try {
          def = JSON.parse(String(input.definition_json));
        } catch (e: any) {
          return `definition_json is not valid JSON: ${e.message}`;
        }
        const missing = [
          'featureName',
          'baseRoute',
          'moduleClassName',
          'controllerClassName',
          'serviceClassName',
        ].filter((k) => !def[k]);
        if (missing.length) return `Definition is missing: ${missing.join(', ')}`;
        if (!Array.isArray(def.routes) || !def.routes.length) return 'Definition needs a non-empty routes array';
        fs.mkdirSync(DEFINITIONS_DIR, { recursive: true });
        const file = path.join(DEFINITIONS_DIR, `${base}.api.json`);
        fs.writeFileSync(file, JSON.stringify(def, null, 2) + '\n', 'utf-8');
        return `✓ Wrote src/api-definitions/${base}.api.json`;
      }

      case 'generate_api': {
        const def = String(input.definition ?? '').replace(/\.api\.json$/, '');
        if (!/^[a-z0-9][a-z0-9-_]*$/i.test(def)) return 'Invalid definition name';
        const r = spawnSync(
          'npx',
          ['ts-node', '--transpile-only', 'scripts/generate-api.ts', `--file=${def}`, '--output=src'],
          { cwd: ROOT, encoding: 'utf-8', shell: true, timeout: 120000 },
        );
        const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
        const ok = r.status === 0 || out.includes('Generated');
        return (ok ? '✓ Generation finished (lint warnings are harmless)\n' : '✗ Generation failed\n') + out.slice(-1500);
      }

      case 'write_file': {
        const abs = resolveWritable(String(input.path ?? ''));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const existed = fs.existsSync(abs);
        if (existed) {
          // Keep the previous version so every edit can be undone.
          const bak = path.join(ROOT, '.claude', 'agent-backups', String(Date.now()), path.relative(ROOT, abs));
          fs.mkdirSync(path.dirname(bak), { recursive: true });
          fs.copyFileSync(abs, bak);
        }
        fs.writeFileSync(abs, String(input.content ?? ''), 'utf-8');
        return `✓ ${existed ? 'Updated' : 'Created'} ${path.relative(ROOT, abs).replace(/\\/g, '/')}`;
      }

      case 'start_app': {
        if (appProcess) {
          killTree(appProcess);
          appProcess = null;
        }
        appLogs = [];
        appProcess = spawn('npx', ['ts-node', '--transpile-only', 'src/main.ts'], {
          cwd: ROOT,
          shell: true,
          env: { ...process.env, PORT: String(APP_PORT) },
        });
        appProcess.stdout?.on('data', pushLog);
        appProcess.stderr?.on('data', pushLog);
        const ok = await waitForApp(60000);
        if (ok) return `✓ App is running at ${APP_URL}/api (Swagger: ${APP_URL}/api-docs)`;
        return `✗ App did not start within 60s. Recent logs:\n${appLogs.slice(-40).join('\n')}`;
      }

      case 'stop_app': {
        if (!appProcess) return 'App is not running';
        killTree(appProcess);
        appProcess = null;
        return '✓ App stopped';
      }

      case 'app_logs':
        return appLogs.length ? appLogs.slice(-60).join('\n') : '(no logs — is the app running?)';

      case 'call_api': {
        if (!appProcess) return 'App is not running — call start_app first';
        const method = String(input.method ?? 'GET').toUpperCase();
        const p = '/' + String(input.path ?? '').replace(/^\/+/, '');
        let body: unknown;
        if (input.body_json) {
          try {
            body = JSON.parse(String(input.body_json));
          } catch (e: any) {
            return `body_json is not valid JSON: ${e.message}`;
          }
        }
        const res = await httpRequest(method, `${APP_URL}/api${p}`, body);
        return `${method} /api${p} → ${res.status}\n${res.body.slice(0, 2500)}`;
      }

      case 'open_browser': {
        const url = new URL(String(input.url));
        if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
          return 'Only localhost URLs can be opened';
        }
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '""', url.toString()], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url.toString()], {
            detached: true,
            stdio: 'ignore',
          }).unref();
        }
        return `✓ Opened ${url.toString()} in the browser`;
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (err: any) {
    return `Tool execution error: ${err.message}`;
  }
}
