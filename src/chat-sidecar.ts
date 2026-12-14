/**
 * Installs the project-aware chat assistant ("chat sidecar") into a repo that
 * api-generator has generated code into.
 *
 * Layout written to <outputDir>/.api-chat/:
 *   server.js      zero-dependency Node server (copied from templates/chat-sidecar)
 *   chat.html      chat UI (copied from public/chat.html)
 *   config.json    target, language, build/test commands, port
 *   definitions/   the .api.json files the APIs were generated from
 *   .env.example   LLM key placeholder
 *   README.md      how to run it
 */
import { existsSync } from 'fs';
import { copyFile, mkdir, readFile, writeFile } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import type { ApiDescription } from './agent';

export interface ChatCommands {
  test: string;
  testFilter: string;
  build: string;
}

export interface SidecarSource {
  file: string; // path of the .api.json that was used
  description: ApiDescription;
}

const LANGUAGES: Record<string, string> = {
  nestjs: 'TypeScript (NestJS)',
  express: 'TypeScript (Express)',
  springboot: 'Java (Spring Boot)',
  aspnet: 'C# (ASP.NET Core)',
  fastapi: 'Python (FastAPI)',
  django: 'Python (Django)',
  laravel: 'PHP (Laravel)',
  gin: 'Go (Gin)',
};

/** Find the api-generator package root (works from src/ via ts-node and dist/src/ when built). */
export function findPackageRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'templates', 'chat-sidecar', 'server.js'))) return dir;
    dir = dirname(dir);
  }
  throw new Error('Could not locate templates/chat-sidecar (is the package installed correctly?)');
}

export function defaultCommands(target: string, outputDir: string): ChatCommands {
  const has = (f: string) => existsSync(join(outputDir, f));
  switch (target) {
    case 'springboot':
      if (has('gradlew') || has('build.gradle') || has('build.gradle.kts')) {
        const g = has('gradlew') ? (process.platform === 'win32' ? 'gradlew.bat' : './gradlew') : 'gradle';
        return { test: `${g} test`, testFilter: '--tests {filter}', build: `${g} compileJava compileTestJava` };
      }
      return { test: 'mvn -q test', testFilter: '-Dtest={filter}', build: 'mvn -q -DskipTests compile test-compile' };
    case 'aspnet':
      return { test: 'dotnet test', testFilter: '--filter {filter}', build: 'dotnet build' };
    case 'fastapi':
    case 'django':
      return { test: 'python -m pytest -q', testFilter: '-k {filter}', build: 'python -m compileall -q .' };
    case 'laravel':
      return { test: 'php artisan test', testFilter: '--filter {filter}', build: 'php -l artisan' };
    case 'gin':
      return { test: 'go test ./...', testFilter: '-run {filter}', build: 'go build ./...' };
    case 'express':
    case 'nestjs':
    default:
      return { test: 'npx jest --no-coverage', testFilter: '{filter}', build: 'npx tsc --noEmit' };
  }
}

async function readJsonIfExists(file: string): Promise<any | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function installChatSidecar(
  outputDir: string,
  sources: SidecarSource[],
): Promise<string> {
  const root = resolve(outputDir);
  const pkg = findPackageRoot();
  const dir = join(root, '.api-chat');
  await mkdir(join(dir, 'definitions'), { recursive: true });

  await copyFile(join(pkg, 'templates', 'chat-sidecar', 'server.js'), join(dir, 'server.js'));
  await copyFile(join(pkg, 'public', 'chat.html'), join(dir, 'chat.html'));

  // Record the definitions so the assistant knows which APIs exist.
  for (const s of sources) {
    await copyFile(s.file, join(dir, 'definitions', basename(s.file)));
  }

  const first = sources[0]?.description;
  const target = first?.target ?? 'nestjs';
  const previous = await readJsonIfExists(join(dir, 'config.json'));
  const defaults = defaultCommands(target, root);
  const config = {
    projectName: basename(root),
    projectRoot: '..',
    target,
    language: LANGUAGES[target] ?? target,
    protocol: first?.protocol ?? 'rest',
    testFramework: first?.testFramework,
    // Keep user edits to port/commands when re-generating.
    port: previous?.port ?? 3100,
    commands: { ...defaults, ...(previous?.commands ?? {}) },
  };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');

  await writeFile(
    join(dir, '.env.example'),
    [
      '# Copy to .env and fill in. Defaults to Gemini; any OpenAI-compatible API works.',
      'GEMINI_API_KEY=',
      '# LLM_BASE_URL=https://api.openai.com/v1',
      '# LLM_API_KEY=',
      '# LLM_MODEL=gpt-4o',
      '# CHAT_PORT=3100',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(join(dir, '.gitignore'), '.env\nbackups/\n', 'utf8');
  await writeFile(
    join(dir, 'README.md'),
    `# .api-chat — project-aware AI assistant

Installed by api-generator. It knows the APIs generated into this repo
(see \`definitions/\`) and can read the code, add business logic to the generated
services, write tests, and run \`${config.commands.build}\` / \`${config.commands.test}\`.

## Run
\`\`\`
cp .api-chat/.env.example .api-chat/.env     # add your GEMINI_API_KEY (or LLM_* settings)
node .api-chat/server.js                     # needs Node 18+
\`\`\`
Open http://localhost:${config.port}/

Edit \`config.json\` to change the port or the build/test commands.
Files it overwrites are backed up in \`backups/\`. Re-running \`api-generator generate\`
refreshes this folder (your \`.env\`, port and commands are kept).
`,
    'utf8',
  );

  return dir;
}
