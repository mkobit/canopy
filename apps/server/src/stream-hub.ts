import type { CanopyV0CommitNotification, CanopyV0StreamEnvelope } from '@canopy/graph-access';
import type { Principal } from './auth';

export const DEFAULT_WS_BUFFER_CAPACITY = 1000;

export interface StreamSocketData {
  readonly graphId: string;
  readonly principal: Principal;
  readonly afterCommitSeq: number;
  readonly bufferCapacity: number;
  readonly initialEnvelopes: readonly CanopyV0StreamEnvelope[];
}

export type StreamSocketHandle = Readonly<{
  id: string;
  data: StreamSocketData;
}> &
  Readonly<{
    sendText: (payload: string) => number;
    closeSocket: (code: number, reason: string) => boolean;
  }>;

interface ActiveSubscription {
  readonly handle: StreamSocketHandle;
  readonly graphId: string;
  readonly bufferCapacity: number;
  readonly queueCell: { current: readonly CanopyV0StreamEnvelope[] };
  readonly closedCell: { current: boolean };
}

export interface StreamHub {
  readonly registerSocket: (handle: StreamSocketHandle) => number;
  readonly unregisterSocket: (socketId: string) => boolean;
  readonly publishCommit: (notification: CanopyV0CommitNotification) => number;
  readonly activeCount: (graphId?: string) => number;
  readonly closeAll: () => number;
}

const serializeEventJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Map ? Object.fromEntries(item) : item,
  );

export const createStreamHub = (): StreamHub => {
  const subscriptionsCell = {
    current: new Map<string, ActiveSubscription>() as ReadonlyMap<string, ActiveSubscription>,
  };

  const sendEnvelope = (
    subscription: ActiveSubscription,
    envelope: CanopyV0StreamEnvelope,
  ): boolean => {
    if (subscription.closedCell.current) return false;
    if (subscription.queueCell.current.length >= subscription.bufferCapacity) {
      subscription.closedCell.current = true;
      const overflowEnvelope: CanopyV0StreamEnvelope = {
        kind: 'overflow_disconnect',
        reason: `Stream buffer capacity (${subscription.bufferCapacity}) exceeded`,
      };
      subscription.handle.sendText(JSON.stringify(overflowEnvelope));
      subscription.handle.closeSocket(1008, 'overflow_disconnect');
      return false;
    }
    subscription.queueCell.current = [...subscription.queueCell.current, envelope];
    subscription.handle.sendText(JSON.stringify(envelope));
    subscription.queueCell.current = subscription.queueCell.current.slice(1);
    return true;
  };

  const registerSocket = (handle: StreamSocketHandle): number => {
    const subscription: ActiveSubscription = {
      handle,
      graphId: handle.data.graphId,
      bufferCapacity: handle.data.bufferCapacity,
      queueCell: { current: [] },
      closedCell: { current: false },
    };
    subscriptionsCell.current = new Map(subscriptionsCell.current).set(handle.id, subscription);
    return handle.data.initialEnvelopes.filter((envelope) => sendEnvelope(subscription, envelope))
      .length;
  };

  const unregisterSocket = (socketId: string): boolean => {
    const existing = subscriptionsCell.current.get(socketId);
    if (existing) {
      existing.closedCell.current = true;
    }
    subscriptionsCell.current = new Map(
      [...subscriptionsCell.current].filter(([id]) => id !== socketId),
    );
    return existing !== undefined;
  };

  const publishCommit = (notification: CanopyV0CommitNotification): number => {
    const envelopes: readonly CanopyV0StreamEnvelope[] = notification.events.map((event) => ({
      kind: 'event',
      commitSeq: notification.commitSeq,
      eventId: event.eventId,
      eventJson: serializeEventJson(event),
    }));
    const targets = [...subscriptionsCell.current.values()].filter(
      (subscription) => subscription.graphId === notification.graphId,
    );
    return targets.flatMap((subscription) =>
      envelopes.filter((envelope) => sendEnvelope(subscription, envelope)),
    ).length;
  };

  const activeCount = (graphId?: string): number =>
    graphId === undefined
      ? subscriptionsCell.current.size
      : [...subscriptionsCell.current.values()].filter((sub) => sub.graphId === graphId).length;

  const closeAll = (): number => {
    const subscriptions = [...subscriptionsCell.current.values()];
    subscriptionsCell.current = new Map();
    const closedCount = subscriptions.map((item) => {
      item.closedCell.current = true;
      item.handle.closeSocket(1001, 'server_shutdown');
      return 1;
    }).length;
    return closedCount;
  };

  return {
    registerSocket,
    unregisterSocket,
    publishCommit,
    activeCount,
    closeAll,
  };
};
