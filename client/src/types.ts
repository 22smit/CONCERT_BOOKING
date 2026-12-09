export interface Seat {
  id: string;
  section: string;
  sectionCode: string;
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  status: 'available' | 'held' | 'sold';
  heldByMe: boolean;
  holdExpiresAt: number | null;
}

export interface Hold {
  holdId: string;
  expiresAt: number;
  seats: Seat[];
  totalCents: number;
}

export interface Booking {
  bookingId: string;
  showId: string;
  customerName: string;
  customerEmail: string;
  totalCents: number;
  paymentRef: string;
  createdAt: number;
  seats: Array<{
    id: string;
    section: string;
    rowLabel: string;
    seatNumber: number;
    priceCents: number;
  }>;
}

export interface ShowInfo {
  id: string;
  title: string;
  artist: string;
  venue: string;
  eventDate: string;
}

export interface ShowState {
  serverTime: number;
  holdTtlSeconds: number;
  maxSeatsPerHold: number;
  show: ShowInfo;
  seats: Seat[];
  activeHold: Hold | null;
  bookings: Booking[];
}

export interface ApiErrorPayload {
  error?: {
    code?: string;
    message?: string;
    unavailableSeatIds?: string[];
  };
}
