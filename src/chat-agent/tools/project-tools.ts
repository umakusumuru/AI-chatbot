import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const PROJECT_ROOT = process.cwd();

const EXCLUDED = new Set(['node_modules', '.git', 'dist', 'coverage', '.claude', '__pycache__']);

function safePath(filePath: string): string {
  const resolved = path.resolve(PROJECT_ROOT, filePath);
  if (!resolved.startsWith(PROJECT_ROOT)) {
    throw new Error('Access denied: path is outside the project root');
  }
  return resolved;
}

export const toolDefinitions = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description:
        'Read the contents of a file in the project. Provide the path relative to the project root.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'File path relative to project root, e.g. src/app.module.ts',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_files',
      description: 'List files and directories at a path in the project.',
      parameters: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: 'Directory path relative to project root. Use "." for root.',
          },
          recursive: {
            type: 'boolean',
            description: 'List recursively up to depth 4. Default false.',
          },
        },
        required: ['directory'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'search_code',
      description:
        'Search for text or a regex pattern across source files in the project. Returns matching lines with file path and line number.',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Text or regex pattern to search (case-insensitive).',
          },
          file_extension: {
            type: 'string',
            description: 'File extension filter, e.g. ".ts", ".java". Default ".ts".',
          },
          directory: {
            type: 'string',
            description: 'Subdirectory to search in relative to project root. Default "src".',
          },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_tests',
      description:
        'Run Jest unit tests. Returns the full test output including pass/fail status, errors, and stack traces.',
      parameters: {
        type: 'object',
        properties: {
          file_pattern: {
            type: 'string',
            description: 'Jest test file filter, e.g. "user.service" or "chat". Optional.',
          },
          test_name: {
            type: 'string',
            description: 'Test name pattern (--testNamePattern). Optional.',
          },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'check_build',
      description:
        'Run the TypeScript compiler to check for build and type errors. Returns any compilation errors with file, line, and message.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_lint',
      description:
        'Run ESLint to find code quality issues and style violations in the project source.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'File or directory to lint relative to project root. Default "src".',
          },
        },
      },
    },
  },
];

export function executeTool(name: string, input: Record<string, unknown>): string {
  try {
    switch (name) {
      case 'read_file': {
        const absPath = safePath(input.path as string);
        if (!fs.existsSync(absPath)) return `File not found: ${input.path}`;
        if (fs.statSync(absPath).isDirectory()) return `${input.path} is a directory, not a file`;
        const content = fs.readFileSync(absPath, 'utf-8');
        const lines = content.split('\n');
        if (lines.length > 400) {
          return (
            lines.slice(0, 400).join('\n') + `\n\n[... ${lines.length - 400} more lines truncated]`
          );
        }
        return content || '(empty file)';
      }

      case 'list_files': {
        const absDir = safePath((input.directory as string) || '.');
        if (!fs.existsSync(absDir)) return `Directory not found: ${input.directory}`;
        const recursive = Boolean(input.recursive);
        const results: string[] = [];

        function walk(dir: string, depth: number) {
          if (depth > 4) return;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const e of entries) {
            if (EXCLUDED.has(e.name)) continue;
            const rel = path.relative(PROJECT_ROOT, path.join(dir, e.name));
            if (e.isDirectory()) {
              results.push(`${rel}/`);
              if (recursive) walk(path.join(dir, e.name), depth + 1);
            } else {
              results.push(rel);
            }
          }
        }

        walk(absDir, 0);
        return results.length ? results.join('\n') : '(empty directory)';
      }

      case 'search_code': {
        const pattern = input.pattern as string;
        const ext = (input.file_extension as string) || '.ts';
        const searchDir = safePath((input.directory as string) || 'src');
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, 'gi');
        } catch {
          regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        }
        const results: string[] = [];

        function searchIn(dir: string) {
          if (!fs.existsSync(dir)) return;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const e of entries) {
            if (EXCLUDED.has(e.name)) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              searchIn(full);
            } else if (e.name.endsWith(ext)) {
              try {
                const lines = fs.readFileSync(full, 'utf-8').split('\n');
                for (let i = 0; i < lines.length; i++) {
                  regex.lastIndex = 0;
                  if (regex.test(lines[i])) {
                    const rel = path.relative(PROJECT_ROOT, full);
                    results.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
                  }
                }
              } catch {
                // skip unreadable files
              }
            }
          }
        }

        searchIn(searchDir);
        if (!results.length) return 'No matches found';
        const limited = results.slice(0, 100);
        const extra = results.length > 100 ? `\n... (${results.length - 100} more matches)` : '';
        return limited.join('\n') + extra;
      }

      case 'run_tests': {
        const filePattern = input.file_pattern as string;
        const testName = input.test_name as string;
        const args = ['--config', 'jest.config.ts', '--no-coverage'];
        if (filePattern) args.push(filePattern);
        if (testName) args.push('--testNamePattern', `"${testName}"`);

        // Jest prints results to stderr, so capture both streams (execSync drops stderr on success).
        const r = spawnSync(`npx jest ${args.join(' ')}`, {
          cwd: PROJECT_ROOT,
          encoding: 'utf-8',
          timeout: 180000,
          shell: true,
        });
        const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
        if (r.error) return `Test run did not complete: ${r.error.message}\n${out.slice(-3000)}`;
        return `${r.status === 0 ? 'TESTS PASSED' : 'TESTS FAILED'}\n${out.slice(-5000)}`;
      }

      case 'check_build': {
        try {
          const out = execSync('npx tsc -p tsconfig.build.json --noEmit', {
            cwd: PROJECT_ROOT,
            encoding: 'utf-8',
            timeout: 60000,
            shell: true,
          } as any) as string;
          return out.trim() || '✓ Build successful — no TypeScript errors found';
        } catch (e: any) {
          const out = [e.stdout, e.stderr].filter(Boolean).join('\n').trim();
          return out || e.message;
        }
      }

      case 'run_lint': {
        const lintTarget = safePath((input.path as string) || 'src');
        try {
          const out = execSync(`npx eslint "${lintTarget}" --ext .ts`, {
            cwd: PROJECT_ROOT,
            encoding: 'utf-8',
            timeout: 30000,
            shell: true,
          } as any) as string;
          return out.trim() || '✓ No lint errors found';
        } catch (e: any) {
          const out = [e.stdout, e.stderr].filter(Boolean).join('\n').trim();
          return out || e.message;
        }
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (err: any) {
    return `Tool execution error: ${err.message}`;
  }
}
