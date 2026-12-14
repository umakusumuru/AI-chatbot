import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import { toolDefinitions as readOnlyTools, executeTool as executeProjectTool, PROJECT_ROOT } from './tools/project-tools';
import { devToolDefinitions, executeDevTool, DEV_TOOL_NAMES } from './tools/dev-tools';

const toolDefinitions = [...readOnlyTools, ...devToolDefinitions];
const executeTool = async (name: string, input: Record<string, unknown>): Promise<string> =>
  DEV_TOOL_NAMES.has(name) ? executeDevTool(name, input) : executeProjectTool(name, input);

// Gemini via its OpenAI-compatible endpoint. Override LLM_* to use another provider.
const LLM_BASE_URL =
  process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/';
const LLM_API_KEY = process.env.GEMINI_API_KEY || process.env.LLM_API_KEY || '';
const MODEL = process.env.LLM_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const MAX_TOKENS = 8192;
const MAX_TOOL_ITERATIONS = 30;

const SYSTEM_PROMPT = `You are an AI assistant embedded in the api-generator project — a technology-independent code generator that produces REST, GraphQL, and gRPC APIs for NestJS, Express, Spring Boot, ASP.NET Core, FastAPI, and more, all from a single JSON definition file.

Project root: ${PROJECT_ROOT}

Key directories:
- src/                 TypeScript source (agent, cli, main, app module)
- src/targets/         Framework-specific generators (express, springboot, aspnet, fastapi, graphql, grpc)
- src/api-definitions/ Sample .api.json input files
- src/chat-agent/      This AI agent (you!)
- scripts/             Build, generation, and test helper scripts

You help developers with:
1. Checking whether specific functionality or code exists in the project
2. Reporting bugs, issues, or code quality problems with precise file:line references
3. Code refactoring suggestions with concrete before/after examples
4. Finding and explaining TypeScript build errors
5. Running unit tests and diagnosing root causes of failures

You also act as a JUNIOR DEVELOPER who can build and verify a new API end to end:
6. Create an API: write_api_definition -> generate_api (template script, free: never hand-write boilerplate)
7. Add business logic: read the generated service, then edit it with write_file (keep all existing code)
8. Add tests for that logic: extend the generated *.service.spec.ts with write_file, then run_tests
9. Verify: check_build, run_tests, then start_app, call_api for each route, and open_browser on the Swagger URL
10. If something fails, read the error, fix the code and retry (max 3 attempts per problem), then report honestly

Developer workflow rules:
- Never delete or weaken an existing test/assertion to make it pass; fix the code instead
- Only edit files that belong to the task (the new feature's files). If you find a bug or build error in unrelated, pre-existing code, REPORT it with file:line and ask before changing it - the developer may have uncommitted work there
- Only edit files under src/, scripts/, public/; never touch .env
- After editing code, call start_app again (it restarts) before calling the API
- Finish every build task with a short report: files changed, tests passed/failed, API responses seen, anything still broken

Working rules:
- Always use tools to investigate before answering questions about the codebase — do not guess
- When checking for functionality, use search_code and then read_file to understand context
- When asked about errors, use check_build or run_lint first
- When asked about test failures, use run_tests and then read the source to find root cause
- Cite specific file paths and line numbers in every finding
- Format code examples in markdown fenced code blocks with the language tag
- Be direct and concise — developers want facts and fixes, not explanations of process`;

export type AgentEvent =
  | { type: 'thinking'; message: string }
  | { type: 'tool_call'; tool: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool: string; result: string }
  | { type: 'text'; content: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

type ChatMessage = OpenAI.ChatCompletionMessageParam;

@Injectable()
export class ChatAgentService implements OnModuleInit {
  private readonly logger = new Logger(ChatAgentService.name);
  private openai!: OpenAI;
  private sessions = new Map<string, ChatMessage[]>();

  onModuleInit() {
    this.logger.log(`Chat agent LLM: model="${MODEL}" baseURL="${LLM_BASE_URL}"`);
    if (!LLM_API_KEY) {
      this.logger.warn('GEMINI_API_KEY is not set — chat requests will fail');
    }
    this.openai = new OpenAI({
      apiKey: LLM_API_KEY,
      baseURL: LLM_BASE_URL,
    });
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  getSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  async *chat(sessionId: string, userMessage: string): AsyncGenerator<AgentEvent> {
    const history = this.sessions.get(sessionId) ?? [];
    history.push({ role: 'user', content: userMessage });

    yield { type: 'thinking', message: 'Analyzing...' };

    let iterations = 0;

    while (iterations < MAX_TOOL_ITERATIONS) {
      iterations++;

      let response: OpenAI.ChatCompletion;
      try {
        // Retry rate limits (429) and transient 5xx errors with backoff before giving up.
        for (let attempt = 0; ; attempt++) {
          try {
            response = await this.openai.chat.completions.create({
              model: MODEL,
              max_tokens: MAX_TOKENS,
              messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
              tools: toolDefinitions,
              tool_choice: 'auto',
            });
            break;
          } catch (e: any) {
            const retryable = e?.status === 429 || e?.status >= 500;
            if (!retryable || attempt >= 4) throw e;
            const wait = 5000 * 2 ** attempt;
            yield { type: 'thinking', message: `Rate limited, retrying in ${wait / 1000}s...` };
            await new Promise((r) => setTimeout(r, wait));
          }
        }
      } catch (err: any) {
        yield { type: 'error', message: `LLM request failed (${MODEL} @ ${LLM_BASE_URL}): ${err.message}` };
        yield { type: 'done' };
        return;
      }

      const choice = response.choices[0];
      const message = choice.message;

      // Gemini may report finish_reason "stop" even when it returns tool calls
      if (message.tool_calls?.length) {
        history.push(message);

        const toolResults: OpenAI.ChatCompletionToolMessageParam[] = [];

        for (const toolCall of message.tool_calls) {
          if (toolCall.type !== 'function') continue;

          let toolInput: Record<string, unknown> = {};
          try {
            toolInput = JSON.parse(toolCall.function.arguments);
          } catch {
            toolInput = {};
          }

          yield { type: 'tool_call', tool: toolCall.function.name, input: toolInput };

          const result = await executeTool(toolCall.function.name, toolInput);
          yield { type: 'tool_result', tool: toolCall.function.name, result: result.slice(0, 3000) };

          toolResults.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });
        }

        history.push(...toolResults);
      } else {
        history.push(message);
        this.sessions.set(sessionId, history);

        if (message.content) {
          yield { type: 'text', content: message.content };
        }
        break;
      }
    }

    yield { type: 'done' };
  }
}
