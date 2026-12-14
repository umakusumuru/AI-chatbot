import { Module } from '@nestjs/common';
import { ChatAgentController } from './chat-agent.controller';
import { ChatAgentService } from './chat-agent.service';

@Module({
  controllers: [ChatAgentController],
  providers: [ChatAgentService],
})
export class ChatAgentModule {}
