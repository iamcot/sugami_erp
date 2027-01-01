import { Module } from '@nestjs/common';
import { InventoryController } from '../inventory/inventory.controller.js';
import { StockDocumentsController } from '../stock-documents/stock-documents.controller.js';
import { AssistantInventoryController } from './assistant-inventory.controller.js';
import { AssistantController } from './assistant.controller.js';

@Module({
  controllers: [AssistantController, AssistantInventoryController],
  // Reused as plain classes, so the assistant follows exactly the same stock rules as the screens.
  providers: [InventoryController, StockDocumentsController],
})
export class AssistantModule {}
