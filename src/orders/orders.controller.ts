import {
  Controller,
  Body,
  Param,
  Get,
  Post,
  Put,
  Delete,
  Patch,
} from '@nestjs/common';
import {
  ApiBody,
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/CreateOrderDto.dto';

/**
 * OrdersController
 *
 * Handles HTTP requests for the orders feature.
 * Routes are prefixed with /orders.
 */
@ApiTags('orders')
@Controller('orders')
export class OrdersController {
  /**
   * Constructor
   * @param service - The OrdersService instance
   */
  constructor(private readonly service: OrdersService) {}

  /**
   * Fetch all orders
   * @returns Observable of type { id: string; customerName: string; amount: number }[]
   */
  @Get('')
  @ApiOperation({ summary: 'Fetch all orders' })
  @ApiResponse({ status: 200, description: 'Successful response.' })
  @ApiBadRequestResponse({ description: 'Invalid request.' })
  getAllOrders(): Observable<
    { id: string; customerName: string; amount: number }[]
  > {
    return this.service.getAllOrders();
  }

  /**
   * Create a new order
   * @param body - The request payload (CreateOrderDto)
   * @returns Observable of type { id: string; customerName: string; amount: number }
   */
  @Post('create')
  @ApiOperation({ summary: 'Create a new order' })
  @ApiResponse({ status: 200, description: 'Successful response.' })
  @ApiBadRequestResponse({ description: 'Invalid request.' })
  @ApiBody({ type: CreateOrderDto })
  createOrder(
    @Body() body: CreateOrderDto
  ): Observable<{ id: string; customerName: string; amount: number }> {
    return this.service.createOrder(body);
  }

  /**
   * Get order by ID
   * @param id - The resource identifier
   * @returns Observable of type { id: string; customerName: string; amount: number }
   */
  @Get(':id')
  @ApiOperation({ summary: 'Get order by ID' })
  @ApiResponse({ status: 200, description: 'Successful response.' })
  @ApiBadRequestResponse({ description: 'Invalid request.' })
  @ApiNotFoundResponse({ description: 'Resource not found.' })
  getOrderById(
    @Param('id') id: string
  ): Observable<{ id: string; customerName: string; amount: number }> {
    return this.service.getOrderById(id);
  }
}
