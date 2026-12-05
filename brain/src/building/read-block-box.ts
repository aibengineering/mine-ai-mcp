// Reading a box of blocks from the runtime: the boxes `view_blocks` takes, cut to the cells asked for.
import { areaKey, BOX_HALF_HEIGHT, BOX_HALF_WIDTH, viewBoxSchema, type BlockArea, type BlockKind, type Position } from "../runtime-client.ts";

type ViewRead = NonNullable<NonNullable<ReturnType<typeof viewBoxSchema.parse>["result"]["blocks"]>["box"]>;

/**
 * The blocks between `min` and `max` (both corners inclusive), read in the boxes `view_blocks` allows (9 wide, 7 high per
 * read). `view` answers one `view_blocks` input; a cell the runtime has not loaded comes back named `unloaded`. Cells outside the corners
 * that a box covers are dropped, so the area holds exactly the box.
 */
export async function readBlockBox(view: (input: Record<string, unknown>) => Promise<unknown>, min: Position, max: Position): Promise<BlockArea> {
  const blocks = new Map<string, string>();
  const kinds: Record<string, BlockKind> = {};
  for (const centre of boxCentres(min, max)) {
    const read = viewBoxSchema.parse(await view({ box: { ...centre, half_width: BOX_HALF_WIDTH, half_height: BOX_HALF_HEIGHT } })).result.blocks?.box;
    if (read === null || read === undefined) continue;
    Object.assign(kinds, read.kinds);
    keepCells(blocks, read, centre, min, max);
  }
  return { blocks, kinds };
}

/** The centres of the boxes that cover `min`..`max`, in the order they are read. */
function* boxCentres(min: Position, max: Position): Generator<Position> {
  const [W, H] = [BOX_HALF_WIDTH * 2 + 1, BOX_HALF_HEIGHT * 2 + 1];
  for (let x = min.x; x <= max.x; x += W) for (let z = min.z; z <= max.z; z += W) for (let y = min.y; y <= max.y; y += H) {
    yield { x: x + BOX_HALF_WIDTH, y: y + BOX_HALF_HEIGHT, z: z + BOX_HALF_WIDTH };
  }
}

/** Puts into `blocks` the cells of one read that lie inside `min`..`max`; the read's first column is the centre's west edge. */
function keepCells(blocks: Map<string, string>, read: ViewRead, centre: Position, min: Position, max: Position): void {
  const cells = read.layers.flatMap((layer) => layer.rows.flatMap((row) => row.blocks.map((name, index) => ({ name, x: centre.x - BOX_HALF_WIDTH + index, y: layer.y, z: row.z }))));
  for (const { name, x, y, z } of cells) {
    if (x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z) blocks.set(areaKey(x, y, z), name);
  }
}
