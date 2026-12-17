/** One entity attribute as the server sends it: a base value and its modifiers, read by every reader of the bot's own attributes. */
export interface Attribute {
  readonly value: number;
  readonly modifiers: readonly { readonly amount: number; readonly operation: number }[];
}

/** base + operation 0 amounts, then operation 1 (of the sum), then operation 2 (of the running total): `mineflayer/lib/plugins/explosion.js:40-56`. */
export function attributeValue(attribute: Attribute): number {
  const added = attribute.modifiers.reduce((total, modifier) => (modifier.operation === 0 ? total + modifier.amount : total), attribute.value);
  const scaled = attribute.modifiers.reduce((total, modifier) => (modifier.operation === 1 ? total + added * modifier.amount : total), added);
  return attribute.modifiers.reduce((total, modifier) => (modifier.operation === 2 ? total + total * modifier.amount : total), scaled);
}
