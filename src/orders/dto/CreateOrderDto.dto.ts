import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Data Transfer Object for CreateOrderDto
 * Defines the structure of request/response data
 */

export class CreateOrderDto {
  @ApiProperty({ required: true, type: String })
  @IsString()
  @IsNotEmpty()
  /** customerName field (required) */
  customerName!: string;

  @ApiProperty({ required: true, type: Number })
  @IsNumber()
  @IsNotEmpty()
  /** amount field (required) */
  amount!: number;
}
