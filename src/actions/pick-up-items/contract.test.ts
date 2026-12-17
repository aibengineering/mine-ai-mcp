import assert from 'node:assert/strict';
import test from 'node:test';

import {parsePickUpItemsRequest, pickUpItemsInputSchema, pickUpItemsResultSchema} from './contract.js';

test('pickup sightings accept a confirmed collector and require nullable collector evidence', () => {
  const sighting = {id: 1, item: 'gold_ingot', observedCount: 1, position: {x: 0, y: 0, z: 0}, outcome: 'taken_by_other', takenBy: 'piglin'};
  const pickup = {item: null, center: sighting.position, radius: 8, observed: 1, collected: 0, gainedByItem: {}, emptySlots: 1, sightings: [sighting], recovery: null};
  const result = {status: 'failed', error: 'no pickup', pickup};
  assert.throws(() => pickUpItemsResultSchema.parse({...result, pickup: {...pickup, sightings: [{...sighting, takenBy: undefined}]}}));
});

test('pickup area requires either all coordinates or none and caps its loaded radius', () => {
  assert.throws(() => pickUpItemsInputSchema.parse({x: 1, radius: 8}), /x, y, and z/);
  assert.throws(() => pickUpItemsInputSchema.parse({radius: 33}));
  assert.deepEqual(parsePickUpItemsRequest({item: 'cobblestone', x: 1, y: 2, z: 3}), {
    item: 'cobblestone',
    center: {x: 1, y: 2, z: 3},
    radius: 8,
    recoverDeathItems: false,
  });
});

test('death recovery owns its centre and rejects conflicting coordinates', () => {
  assert.throws(
      () => pickUpItemsInputSchema.parse({recover_death_items: true, x: 1, y: 2, z: 3}), /retained death position/);
  assert.deepEqual(parsePickUpItemsRequest({recover_death_items: true}), {
    radius: 8,
    recoverDeathItems: true,
  });
});

test('recovery evidence carries a nullable nonnegative server age', () => {
  const position = {x: 0, y: 64, z: 0};
  const result = {status: 'failed', error: 'none seen', pickup: {item: null, center: position, radius: 16,
    observed: 0, collected: 0, gainedByItem: {}, emptySlots: 36, sightings: [],
    recovery: {dimension: 'overworld', position, observedAt: '2026-12-05T00:00:00Z', cause: null, wallAgeMs: 360_000, worldTicksAgo: 0}}};
  assert.doesNotThrow(() => pickUpItemsResultSchema.parse(result));
  assert.doesNotThrow(() => pickUpItemsResultSchema.parse({...result, pickup: {...result.pickup,
    recovery: {...result.pickup.recovery, worldTicksAgo: null}}}));
  assert.throws(() => pickUpItemsResultSchema.parse({...result, pickup: {...result.pickup,
    recovery: {...result.pickup.recovery, worldTicksAgo: -1}}}));
  const {worldTicksAgo: _age, ...legacy} = result.pickup.recovery;
  const parsed = pickUpItemsResultSchema.parse({...result, pickup: {...result.pickup, recovery: legacy}});
  assert.equal(parsed.pickup.recovery?.worldTicksAgo, null, 'historical recovery receipts have unknown game age');
});
