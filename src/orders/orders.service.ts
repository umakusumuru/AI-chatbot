import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { CreateOrderDto } from './dto/CreateOrderDto.dto';

/**
 * OrdersService
 *
 * Service for the orders feature.
 * Contains business logic for all orders operations.
 */
@Injectable()
export class OrdersService {
  /**
   * Fetch all orders
   *
   * @returns Observable of type { id: string; customerName: string; amount: number }[]
   */
  getAllOrders(): Observable<
    { id: string; customerName: string; amount: number }[]
  > {
    // Test data - Replace with actual business logic
    return of([
      {
        id: '1',
        name: 'Sample Item 1',
        email: 'item1@example.com',
      },
      {
        id: '2',
        name: 'Sample Item 2',
        email: 'item2@example.com',
      },
    ] as unknown as { id: string; customerName: string; amount: number }[]);
  }

  /**
   * Create a new order
   *
   * @param body - The request payload (CreateOrderDto)
   * @returns Observable of type { id: string; customerName: string; amount: number }
   */
  createOrder(
    body: CreateOrderDto
  ): Observable<{ id: string; customerName: string; amount: number }> {
    const missingFields = ['customerName', 'amount'].filter(
      (key) => !(body as any)?.[key]
    );
    if (missingFields.length) {
      return throwError(
        () =>
          new BadRequestException(
            `Missing required field(s): ${missingFields.join(', ')}`
          )
      );
    }

    // Test data - Replace with actual business logic
    return of({
      ...body,
      id: Math.random().toString(36).substr(2, 9),
      createdAt: new Date(),
      status: 'success',
    } as unknown as { id: string; customerName: string; amount: number });
  }

  /**
   * Get order by ID
   * @param id - The resource identifier
   * @returns Observable of type { id: string; customerName: string; amount: number }
   */
  getOrderById(
    id: string
  ): Observable<{ id: string; customerName: string; amount: number }> {
    if (id === '0') {
      return throwError(() => new NotFoundException('Resource not found'));
    }

    // Test data - Replace with actual business logic
    return of({
      id: id,
      name: 'Sample GetOrderById',
      email: 'sample@example.com',
    } as unknown as { id: string; customerName: string; amount: number });
  }
}
