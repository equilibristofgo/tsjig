import { SagaState, startOrderSaga } from "../api/sagas";
import { MQTTClient, subscribeSagaEvents } from "../mqtt/sagaBroker";

/** OrderSagaController exposes actions and MQTT event wiring for the SagaDashboard UI. */
export interface OrderSagaController {
  submitOrder: (orderId: string, sku: string, quantity: number, amountCents: number) => Promise<SagaState>;
  connectStream: (onEvent: (topic: string, payload: string) => void) => void;
}

/** useOrderSaga orchestrates OpenAPI saga submission and live MQTT status streaming. */
export function useOrderSaga(mqtt: MQTTClient): OrderSagaController {
  return {
    submitOrder: (order_id, sku, quantity, amount_cents) =>
      startOrderSaga({ order_id, sku, quantity, amount_cents }),
    connectStream: (onEvent) => subscribeSagaEvents(mqtt, onEvent),
  };
}
