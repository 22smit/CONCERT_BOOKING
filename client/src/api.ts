import type { ApiErrorPayload, Booking, Hold, ShowState } from './types';

const SESSION_STORAGE_KEY = 'concert_booking_session_id';

export function getOrCreateSessionId(): string {
  let id = localStorage.getItem(SESSION_STORAGE_KEY);
  if (!id) {
    id = `sess_${crypto.randomUUID()}`;
    localStorage.setItem(SESSION_STORAGE_KEY, id);
  }
  return id;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly unavailableSeatIds: string[];

  constructor(
    status: number,
    code: string,
    message: string,
    unavailableSeatIds: string[] = []
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.unavailableSeatIds = unavailableSeatIds;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const sessionId = getOrCreateSessionId();
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Id': sessionId,
      ...(init?.headers ?? {}),
    },
  });

  const data = (await res.json().catch(() => ({}))) as ApiErrorPayload & T;

  if (!res.ok) {
    throw new ApiRequestError(
      res.status,
      data.error?.code ?? 'REQUEST_FAILED',
      data.error?.message ?? 'Request failed. Please try again.',
      data.error?.unavailableSeatIds ?? []
    );
  }

  return data;
}

export function fetchShowState(): Promise<ShowState> {
  return requestJson<ShowState>('/api/show');
}

export function createHold(seatIds: string[]): Promise<Hold> {
  return requestJson<Hold>('/api/holds', {
    method: 'POST',
    body: JSON.stringify({ seatIds }),
  });
}

export function releaseHold(holdId: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(`/api/holds/${encodeURIComponent(holdId)}`, {
    method: 'DELETE',
  });
}

export function confirmBooking(params: {
  holdId: string;
  customerName: string;
  customerEmail: string;
  cardNumber: string;
  idempotencyKey: string;
}): Promise<Booking> {
  return requestJson<Booking>('/api/bookings', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function subscribeToSeatEvents(
  onUpdate: () => void,
  onConnectionChange: (connected: boolean) => void
): () => void {
  const source = new EventSource('/api/events');

  source.addEventListener('connected', () => {
    onConnectionChange(true);
  });

  source.addEventListener('seats_updated', () => {
    onUpdate();
  });

  source.onerror = () => {
    onConnectionChange(false);
  };

  return () => {
    source.close();
  };
}
