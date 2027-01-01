import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators.js';
import { parseInput } from '../common/validation.js';
import { InventoryController } from '../inventory/inventory.controller.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StockDocumentsController } from '../stock-documents/stock-documents.controller.js';
import { inShop } from './assistant-shop.js';
import { AssistantGuard, AssistantWriteGuard } from './assistant.guard.js';

const MovementsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(30) });
const CreateBody = z
  .object({ reason: z.string().trim().max(240).optional(), confirm: z.unknown().optional() })
  .loose();

/** The assistant has no user account; its documents are marked in the reason instead. */
const ASSISTANT = {};
const MARK = 'Meo Meo';

/**
 * Stock management for the Meo Meo voice assistant: look up stock, read a SKU's stock card, and make
 * stock documents. Same rules as the Tồn kho and Phiếu kho screens (it calls the same code); every route
 * takes `?shop=`. Writing takes two calls on purpose: create always leaves a draft to read back to the
 * owner, and only confirm moves stock.
 */
@Controller('assistant')
@Public()
@UseGuards(AssistantGuard)
export class AssistantInventoryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryController,
    private readonly documents: StockDocumentsController,
  ) {}

  /** Stock per SKU, with search (`q`) and `view` = all | in | out | negative | low. */
  @Get('inventory')
  list(@Query() query: unknown) {
    return inShop(this.prisma, query, () => this.inventory.list(query));
  }

  /** Latest stock movements of one SKU, newest first. Notes are left out: they may name a customer. */
  @Get('inventory/:sku/movements')
  movements(@Param('sku') sku: string, @Query() query: unknown) {
    return inShop(this.prisma, query, async () => {
      const { limit } = parseInput(MovementsQuery, query);
      const db = this.prisma.client;
      const variant = await db.variant.findFirst({
        where: { sku },
        select: { id: true, sku: true, optionValues: true, product: { select: { name: true } } },
      });
      if (!variant) throw new NotFoundException(`Không có mã hàng ${sku}`);
      const rows = await db.stockMovement.findMany({
        where: { variantId: variant.id },
        orderBy: { id: 'desc' },
        take: limit,
        select: {
          type: true,
          qtyDelta: true,
          balanceAfter: true,
          unitCost: true,
          occurredAt: true,
          warehouse: { select: { code: true } },
          document: { select: { code: true } },
        },
      });
      return {
        sku: variant.sku,
        name: variant.product.name,
        optionValues: variant.optionValues,
        movements: rows.map((m) => ({
          at: m.occurredAt.toISOString(),
          type: m.type,
          warehouse: m.warehouse.code,
          qtyDelta: Number(m.qtyDelta),
          balanceAfter: Number(m.balanceAfter),
          unitCost: m.unitCost === null ? null : Number(m.unitCost),
          document: m.document?.code ?? null,
        })),
      };
    });
  }

  @Get('stock-documents')
  listDocuments(@Query() query: unknown) {
    return inShop(this.prisma, query, () => this.documents.list(query));
  }

  @Get('stock-documents/:code')
  getDocument(@Param('code') code: string, @Query() query: unknown) {
    return inShop(this.prisma, query, () => this.documents.get(code));
  }

  /** New draft receipt (`receipt`) or stock count (`count`). Does not move stock. */
  @Post('stock-documents')
  @UseGuards(AssistantWriteGuard)
  createDocument(@Body() body: unknown, @Query() query: unknown) {
    const input = parseInput(CreateBody, body);
    if (input.confirm)
      throw new BadRequestException('Phiếu của trợ lý luôn là nháp, xác nhận bằng lệnh riêng');
    const reason = input.reason ? `${MARK}: ${input.reason}` : MARK;
    return inShop(this.prisma, query, () =>
      this.documents.create({ ...input, reason, confirm: false }, ASSISTANT),
    );
  }

  /** Moves stock. Call only after the owner agreed to the draft. */
  @Post('stock-documents/:code/confirm')
  @HttpCode(200)
  @UseGuards(AssistantWriteGuard)
  confirmDocument(@Param('code') code: string, @Query() query: unknown) {
    return inShop(this.prisma, query, () => this.documents.confirm(code, ASSISTANT));
  }

  /** Drops a draft, or reverses a confirmed document with opposite movements. */
  @Post('stock-documents/:code/cancel')
  @HttpCode(200)
  @UseGuards(AssistantWriteGuard)
  cancelDocument(@Param('code') code: string, @Query() query: unknown) {
    return inShop(this.prisma, query, () => this.documents.cancel(code, ASSISTANT));
  }
}
