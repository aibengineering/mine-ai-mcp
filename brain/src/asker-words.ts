// The words for giving up an order when its asker is known: a refusal that gives the asker's name tells the model that
// the reason reaches them (plan 2026-12-10-order-completion T5a).

/** The clause a refusal adds when an order's asker is known: how to give the order up, and who hears why; empty without an asker. */
export function askerWay(requester: string | undefined | null): string {
  return requester ? `give the order up saying why: ${requester} hears your reason` : "";
}
