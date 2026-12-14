import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { GeneratedModule } from './generated.module';
import { ChatAgentModule } from './chat-agent/chat-agent.module';
import { OrdersModule } from './orders/orders.module';

@Module({
  imports: [GeneratedModule, ChatAgentModule, OrdersModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
