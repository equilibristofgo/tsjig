import { SagaState } from "../api/sagas";

/** SagaDashboardProps passes current saga state to the live dashboard page. */
export interface SagaDashboardProps {
  state?: SagaState;
}

/** SagaDashboard displays real-time Order Saga status (PENDING, COMPLETED, or COMPENSATED). */
export function SagaDashboard({ state }: SagaDashboardProps) {
  return (
    <main>
      <h1>Order Saga Live Monitor</h1>
      {state ? (
        <p>
          Order {state.order_id}: {state.status} (step: {state.last_step})
        </p>
      ) : (
        <p>No active saga selected.</p>
      )}
    </main>
  );
}
