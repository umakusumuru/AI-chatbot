import { Body, Controller, Delete, Get, Param, Post, Res } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { ChatAgentService } from './chat-agent.service';

class ChatDto {
  @IsString()
  sessionId!: string;

  @IsString()
  message!: string;
}

@ApiTags('chat-agent')
@Controller('chat-agent')
export class ChatAgentController {
  constructor(private readonly chatAgentService: ChatAgentService) {}

  @Get('ui')
  @ApiOperation({ summary: 'Open the chat agent web UI' })
  getUi(@Res() res: Response): void {
    const htmlPath = path.join(process.cwd(), 'public', 'chat.html');
    if (!fs.existsSync(htmlPath)) {
      res.status(404).send('Chat UI not found at public/chat.html');
      return;
    }
    res.sendFile(htmlPath);
  }

  @Post('chat')
  @ApiOperation({
    summary: 'Send a message to the AI agent — returns a Server-Sent Events stream',
  })
  @ApiBody({ type: ChatDto })
  async chat(@Body() dto: ChatDto, @Res() res: Response): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    try {
      for await (const event of this.chatAgentService.chat(dto.sessionId, dto.message)) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    } catch (err: any) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    }

    res.end();
  }

  @Delete('chat/:sessionId')
  @ApiOperation({ summary: 'Clear conversation history for a session' })
  clearSession(@Param('sessionId') sessionId: string): { message: string } {
    this.chatAgentService.clearSession(sessionId);
    return { message: `Session ${sessionId} cleared` };
  }

  @Get('sessions')
  @ApiOperation({ summary: 'List active session IDs' })
  listSessions(): { sessions: string[] } {
    return { sessions: this.chatAgentService.getSessions() };
  }
}
