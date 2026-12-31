export type ClusterEvent = { event: string; [key: string]: unknown };

// All the cluster knows about the outside world: it publishes events here.
export interface EventSink {
  publish(event: ClusterEvent): void;
}

// Fan-out to subscribers (T3 subscribes one per WebSocket client).
export class EventBus implements EventSink {
  listeners = new Set<(event: ClusterEvent) => void>();

  subscribe(listener: (event: ClusterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  publish(event: ClusterEvent): void {
    for (const l of this.listeners) l(event);
  }
}
