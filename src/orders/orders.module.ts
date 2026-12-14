import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

/**
 * OrdersModule
 *
 * NestJS module for the orders feature.
 * Declares and exports the controller and service for this domain.
 */
@Module({
  controllers: [OrdersController],
  providers: [OrdersService],
})
export class OrdersModule {}
