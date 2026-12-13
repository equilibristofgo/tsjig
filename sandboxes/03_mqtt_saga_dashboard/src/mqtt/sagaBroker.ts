/** MQTTClient abstracts browser MQTT subscribe/publish operations for deterministic testing. */
export interface MQTTClient {
  subscribe: (topic: string, handler: (payload: string) => void) => void;
  publish: (topic: string, payload: string) => void;
}

/** subscribeSagaEvents listens to AsyncAPI-defined Saga lifecycle topics over MQTT. */
export function subscribeSagaEvents(client: MQTTClient, onEvent: (topic: string, payload: string) => void): void {
  client.subscribe("inventory/reserved", (p) => onEvent("inventory/reserved", p));
  client.subscribe("payment/succeeded", (p) => onEvent("payment/succeeded", p));
  client.subscribe("payment/failed", (p) => onEvent("payment/failed", p));
  client.subscribe("inventory/compensate", (p) => onEvent("inventory/compensate", p));
}
