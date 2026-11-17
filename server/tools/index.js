import { ToolRegistry } from '../agent/toolRegistry.js';
import { registerSearchTools } from './searchTools.js';
import { registerBudgetTools } from './budgetTools.js';
import { registerItineraryTools } from './itineraryTools.js';
export function createTravelRegistry() { const registry=new ToolRegistry(); registerSearchTools(registry); registerBudgetTools(registry); registerItineraryTools(registry); return registry; }
