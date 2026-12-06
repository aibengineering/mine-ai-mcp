// What the brain reads of the runtime's JSON replies to its knowledge and control tools: policy edits, crafting, smelting, drops and call-offs.
// Each schema keeps only the fields the brain uses (`McpBotRuntime` in `runtime-client.ts` parses a reply with it).
import { z } from "zod";

export const policyEditSchema = z.object({ result: z.object({ status: z.string() }) });

/** `call_off_fight`'s result (src/actions/fight-player/contract.ts `callOffFightResultSchema`): a failure carries its error. */
export const callOffFightSchema = z.object({
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("succeeded"), wasMarked: z.boolean(), fightEnded: z.boolean() }),
    z.object({ status: z.enum(["partial", "failed", "cancelled"]), error: z.string().optional() }),
  ]),
});

export const craftingRequirementsSchema = z.object({
  result: z.object({
    status: z.string(),
    error: z.string().optional(),
    requirements: z.object({
      plan: z.object({
        status: z.enum(["ready", "missing_materials", "uncraftable", "planner_failed"]),
        missingMaterials: z.array(z.object({ item: z.string(), count: z.number() })),
        requiredMaterials: z.array(z.object({ item: z.string() })).default([]),
        carriedMaterials: z.array(z.object({ item: z.string(), count: z.number() })).default([]),
        steps: z.array(z.object({ ingredients: z.array(z.object({ item: z.string() })).default([]) })).default([]),
      }).optional(),
    }).optional(),
  }),
});

export const smeltingRecipesSchema = z.object({
  result: z.object({
    status: z.string(),
    smelting: z.object({
      items: z.array(z.object({ item: z.string(), recipes: z.array(z.object({ output: z.string(), count: z.number(), inputs: z.array(z.string()) })) })),
      fuels: z.array(z.object({ item: z.string(), itemsSmelted: z.number() })),
    }).optional(),
  }),
});

export const blockDropsSchema = z.object({
  result: z.object({
    drops: z.object({
      items: z.array(z.object({
        item: z.string(),
        sources: z.array(z.object({ block: z.string(), chance: z.number(), planted: z.boolean(), seed: z.string().optional() })),
        mobs: z.array(z.object({ mob: z.string(), chance: z.number(), hostile: z.boolean(), spawnsInDimension: z.boolean().optional(), loaded: z.number().optional() })).default([]),
      })),
      blocks: z.array(z.object({
        block: z.string(),
        drops: z.array(z.object({ item: z.string(), tool: z.string().optional() })),
      })).default([]),
    }).optional(),
  }),
});
