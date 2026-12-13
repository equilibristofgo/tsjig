import { z } from "zod";

/** SagaStateSchema validates persisted Order Saga snapshots returned by the Go backend. */
export const SagaStateSchema = z.object({
  order_id: z.string(),
  sku: z.string(),
  quantity: z.number().int().positive(),
  amount_cents: z.number().int().positive(),
  status: z.enum(["PENDING", "COMPLETED", "COMPENSATED"]),
  last_step: z.string(),
});

/** SagaState represents the live backend state of a distributed order saga. */
export type SagaState = z.infer<typeof SagaStateSchema>;

/** startOrderSaga triggers a new Order Saga via POST /sagas/orders and validates the response with Zod. */
export async function startOrderSaga(payload: Omit<SagaState, "status" | "last_step">): Promise<SagaState> {
  const res = await fetch("/sagas/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`startOrderSaga failed: ${res.status}`);
  return SagaStateSchema.parse(await res.json());
}
