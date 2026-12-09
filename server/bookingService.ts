import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SHOW_ID } from './db.ts';

export const MAX_SEATS_PER_HOLD = 6;

export class BookingError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'BookingError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface SeatDTO {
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

export interface HoldDTO {
  holdId: string;
  expiresAt: number;
  seats: SeatDTO[];
  totalCents: number;
}

export interface BookingDTO {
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

export interface ShowStateDTO {
  serverTime: number;
  holdTtlSeconds: number;
  maxSeatsPerHold: number;
  show: {
    id: string;
    title: string;
    artist: string;
    venue: string;
    eventDate: string;
  };
  seats: SeatDTO[];
  activeHold: HoldDTO | null;
  bookings: BookingDTO[];
}

export interface PaymentGatewayResult {
  paymentRef: string;
}

export interface PaymentGateway {
  charge(params: {
    amountCents: number;
    cardNumber: string;
    customerName: string;
  }): Promise<PaymentGatewayResult>;
  voidCharge(paymentRef: string): Promise<void>;
}

const defaultPaymentGateway: PaymentGateway = {
  async charge({ cardNumber }) {
    const digits = cardNumber.replace(/\D/g, '');
    if (digits.endsWith('0002')) {
      throw new BookingError(
        402,
        'PAYMENT_DECLINED',
        'Card was declined. Please try a different card.'
      );
    }
    return { paymentRef: `pay_${randomUUID().slice(0, 12)}` };
  },
  async voidCharge() {
    // Simulated void/refund when a hold expires mid-checkout
  },
};

export interface BookingServiceOptions {
  holdTtlMs?: number;
  paymentGateway?: PaymentGateway;
  now?: () => number;
}

export class BookingService {
  private readonly db: DatabaseSync;
  private readonly holdTtlMs: number;
  private readonly paymentGateway: PaymentGateway;
  private readonly now: () => number;

  constructor(db: DatabaseSync, options: BookingServiceOptions = {}) {
    this.db = db;
    this.holdTtlMs = options.holdTtlMs ?? 120_000;
    this.paymentGateway = options.paymentGateway ?? defaultPaymentGateway;
    this.now = options.now ?? (() => Date.now());
  }

  expireStaleHolds(): number {
    const currentTime = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const released = this.expireStaleHoldsInTx(currentTime);
      this.db.exec('COMMIT');
      return released;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private expireStaleHoldsInTx(currentTime: number): number {
    const seatResult = this.db
      .prepare(
        `UPDATE seats
         SET status = 'available', hold_id = NULL, hold_expires_at = NULL
         WHERE status = 'held' AND hold_expires_at <= ?`
      )
      .run(currentTime);

    this.db
      .prepare(
        `UPDATE holds
         SET status = 'expired'
         WHERE status = 'active' AND expires_at <= ?`
      )
      .run(currentTime);

    return Number(seatResult.changes);
  }

  getShowState(sessionId: string, showId = DEFAULT_SHOW_ID): ShowStateDTO {
    this.expireStaleHolds();
    const currentTime = this.now();

    const showRow = this.db
      .prepare('SELECT id, title, artist, venue, event_date FROM shows WHERE id = ?')
      .get(showId) as
      | {
          id: string;
          title: string;
          artist: string;
          venue: string;
          event_date: string;
        }
      | undefined;

    if (!showRow) {
      throw new BookingError(404, 'SHOW_NOT_FOUND', 'Concert show not found.');
    }

    const seatRows = this.db
      .prepare(
        `SELECT s.id, s.section, s.section_code, s.row_label, s.seat_number,
                s.price_cents, s.status, s.hold_id, s.hold_expires_at,
                h.session_id AS hold_session_id
         FROM seats s
         LEFT JOIN holds h ON s.hold_id = h.id
         WHERE s.show_id = ?
         ORDER BY s.row_label ASC, s.seat_number ASC`
      )
      .all(showId) as Array<{
      id: string;
      section: string;
      section_code: string;
      row_label: string;
      seat_number: number;
      price_cents: number;
      status: 'available' | 'held' | 'sold';
      hold_id: string | null;
      hold_expires_at: number | null;
      hold_session_id: string | null;
    }>;

    const seats: SeatDTO[] = seatRows.map((row) => ({
      id: row.id,
      section: row.section,
      sectionCode: row.section_code,
      rowLabel: row.row_label,
      seatNumber: row.seat_number,
      priceCents: row.price_cents,
      status: row.status,
      heldByMe: Boolean(
        sessionId && row.status === 'held' && row.hold_session_id === sessionId
      ),
      holdExpiresAt: row.status === 'held' ? row.hold_expires_at : null,
    }));

    let activeHold: HoldDTO | null = null;
    if (sessionId) {
      const holdRow = this.db
        .prepare(
          `SELECT id, expires_at
           FROM holds
           WHERE show_id = ? AND session_id = ? AND status = 'active' AND expires_at > ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(showId, sessionId, currentTime) as
        | { id: string; expires_at: number }
        | undefined;

      if (holdRow) {
        const heldSeats = seats.filter((s) => s.heldByMe);
        if (heldSeats.length > 0) {
          activeHold = {
            holdId: holdRow.id,
            expiresAt: holdRow.expires_at,
            seats: heldSeats,
            totalCents: heldSeats.reduce((sum, s) => sum + s.priceCents, 0),
          };
        }
      }
    }

    const bookings = sessionId ? this.getBookingsForSession(sessionId, showId) : [];

    return {
      serverTime: currentTime,
      holdTtlSeconds: Math.round(this.holdTtlMs / 1000),
      maxSeatsPerHold: MAX_SEATS_PER_HOLD,
      show: {
        id: showRow.id,
        title: showRow.title,
        artist: showRow.artist,
        venue: showRow.venue,
        eventDate: showRow.event_date,
      },
      seats,
      activeHold,
      bookings,
    };
  }

  private getBookingsForSession(sessionId: string, showId: string): BookingDTO[] {
    const bookingRows = this.db
      .prepare(
        `SELECT id, show_id, customer_name, customer_email, total_cents, payment_ref, created_at
         FROM bookings
         WHERE show_id = ? AND session_id = ?
         ORDER BY created_at DESC`
      )
      .all(showId, sessionId) as Array<{
      id: string;
      show_id: string;
      customer_name: string;
      customer_email: string;
      total_cents: number;
      payment_ref: string;
      created_at: number;
    }>;

    const seatsStmt = this.db.prepare(
      `SELECT id, section, row_label, seat_number, price_cents
       FROM seats
       WHERE booking_id = ?
       ORDER BY row_label ASC, seat_number ASC`
    );

    return bookingRows.map((b) => {
      const seatRows = seatsStmt.all(b.id) as Array<{
        id: string;
        section: string;
        row_label: string;
        seat_number: number;
        price_cents: number;
      }>;

      return {
        bookingId: b.id,
        showId: b.show_id,
        customerName: b.customer_name,
        customerEmail: b.customer_email,
        totalCents: b.total_cents,
        paymentRef: b.payment_ref,
        createdAt: b.created_at,
        seats: seatRows.map((s) => ({
          id: s.id,
          section: s.section,
          rowLabel: s.row_label,
          seatNumber: s.seat_number,
          priceCents: s.price_cents,
        })),
      };
    });
  }

  createHold(params: {
    sessionId: string;
    seatIds: string[];
    showId?: string;
  }): HoldDTO {
    const showId = params.showId ?? DEFAULT_SHOW_ID;
    const sessionId = params.sessionId.trim();
    const uniqueSeatIds = [...new Set(params.seatIds.map((id) => id.trim()).filter(Boolean))];

    if (!sessionId) {
      throw new BookingError(400, 'INVALID_SESSION', 'Session ID is required.');
    }
    if (uniqueSeatIds.length === 0) {
      throw new BookingError(400, 'NO_SEATS_SELECTED', 'Select at least one seat to hold.');
    }
    if (uniqueSeatIds.length > MAX_SEATS_PER_HOLD) {
      throw new BookingError(
        400,
        'TOO_MANY_SEATS',
        `You can hold at most ${MAX_SEATS_PER_HOLD} seats at once.`
      );
    }

    const currentTime = this.now();
    const expiresAt = currentTime + this.holdTtlMs;
    const holdId = `hold_${randomUUID().slice(0, 12)}`;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.expireStaleHoldsInTx(currentTime);

      const existingHold = this.db
        .prepare(
          `SELECT id FROM holds
           WHERE show_id = ? AND session_id = ? AND status = 'active' AND expires_at > ?`
        )
        .get(showId, sessionId, currentTime) as { id: string } | undefined;

      if (existingHold) {
        throw new BookingError(
          409,
          'ACTIVE_HOLD_EXISTS',
          'You already have seats on hold. Complete checkout or release your current hold first.'
        );
      }

      const placeholders = uniqueSeatIds.map(() => '?').join(', ');
      const foundSeats = this.db
        .prepare(
          `SELECT id, section, section_code, row_label, seat_number, price_cents, status
           FROM seats
           WHERE show_id = ? AND id IN (${placeholders})`
        )
        .all(showId, ...uniqueSeatIds) as Array<{
        id: string;
        section: string;
        section_code: string;
        row_label: string;
        seat_number: number;
        price_cents: number;
        status: 'available' | 'held' | 'sold';
      }>;

      if (foundSeats.length !== uniqueSeatIds.length) {
        const foundSet = new Set(foundSeats.map((s) => s.id));
        const missing = uniqueSeatIds.filter((id) => !foundSet.has(id));
        throw new BookingError(404, 'SEAT_NOT_FOUND', `Seat(s) not found: ${missing.join(', ')}`);
      }

      const unavailable = foundSeats.filter((s) => s.status !== 'available');
      if (unavailable.length > 0) {
        throw new BookingError(
          409,
          'SEATS_UNAVAILABLE',
          `Seat(s) ${unavailable.map((s) => s.id).join(', ')} are no longer available.`,
          { unavailableSeatIds: unavailable.map((s) => s.id) }
        );
      }

      this.db
        .prepare(
          `INSERT INTO holds (id, show_id, session_id, status, created_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?)`
        )
        .run(holdId, showId, sessionId, currentTime, expiresAt);

      const claimSeat = this.db.prepare(
        `UPDATE seats
         SET status = 'held', hold_id = ?, hold_expires_at = ?
         WHERE id = ? AND show_id = ? AND status = 'available'`
      );

      for (const seat of foundSeats) {
        const res = claimSeat.run(holdId, expiresAt, seat.id, showId);
        if (Number(res.changes) !== 1) {
          throw new BookingError(
            409,
            'SEATS_UNAVAILABLE',
            `Seat ${seat.id} was claimed by another user.`
          );
        }
      }

      this.db.exec('COMMIT');

      const seats: SeatDTO[] = foundSeats
        .sort((a, b) =>
          a.row_label === b.row_label
            ? a.seat_number - b.seat_number
            : a.row_label.localeCompare(b.row_label)
        )
        .map((s) => ({
          id: s.id,
          section: s.section,
          sectionCode: s.section_code,
          rowLabel: s.row_label,
          seatNumber: s.seat_number,
          priceCents: s.price_cents,
          status: 'held',
          heldByMe: true,
          holdExpiresAt: expiresAt,
        }));

      return {
        holdId,
        expiresAt,
        seats,
        totalCents: seats.reduce((sum, s) => sum + s.priceCents, 0),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  releaseHold(params: { holdId: string; sessionId: string }): void {
    const currentTime = this.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.expireStaleHoldsInTx(currentTime);

      const hold = this.db
        .prepare('SELECT id, session_id, status FROM holds WHERE id = ?')
        .get(params.holdId) as
        | { id: string; session_id: string; status: string }
        | undefined;

      if (!hold) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
      }
      if (hold.session_id !== params.sessionId) {
        throw new BookingError(403, 'FORBIDDEN', 'You cannot release another user’s hold.');
      }
      if (hold.status === 'completed') {
        throw new BookingError(409, 'HOLD_ALREADY_PAID', 'This hold has already been paid.');
      }

      if (hold.status === 'active') {
        this.db.prepare(`UPDATE holds SET status = 'released' WHERE id = ?`).run(hold.id);
        this.db
          .prepare(
            `UPDATE seats
             SET status = 'available', hold_id = NULL, hold_expires_at = NULL
             WHERE hold_id = ? AND status = 'held'`
          )
          .run(hold.id);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async payAndBook(params: {
    holdId: string;
    sessionId: string;
    customerName: string;
    customerEmail: string;
    cardNumber: string;
    idempotencyKey?: string;
  }): Promise<BookingDTO> {
    const customerName = params.customerName.trim();
    const customerEmail = params.customerEmail.trim().toLowerCase();
    const cardNumber = params.cardNumber.replace(/\s+/g, '');
    const idempotencyKey = params.idempotencyKey?.trim() || null;

    if (!customerName) {
      throw new BookingError(400, 'INVALID_NAME', 'Full name is required.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      throw new BookingError(400, 'INVALID_EMAIL', 'Enter a valid email address.');
    }
    if (!/^\d{12,19}$/.test(cardNumber)) {
      throw new BookingError(400, 'INVALID_CARD', 'Enter a valid 12–19 digit card number.');
    }

    // 1. Validate hold and return early on idempotent retries before charging.
    let totalCents = 0;
    let showId = DEFAULT_SHOW_ID;
    let expectedSeatCount = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const currentTime = this.now();
      this.expireStaleHoldsInTx(currentTime);

      if (idempotencyKey) {
        const existing = this.findBookingByIdempotencyKey(idempotencyKey, params.sessionId);
        if (existing) {
          this.db.exec('COMMIT');
          return existing;
        }
      }

      const hold = this.db
        .prepare('SELECT id, show_id, session_id, status, expires_at FROM holds WHERE id = ?')
        .get(params.holdId) as
        | {
            id: string;
            show_id: string;
            session_id: string;
            status: string;
            expires_at: number;
          }
        | undefined;

      if (!hold) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
      }
      if (hold.session_id !== params.sessionId) {
        throw new BookingError(403, 'FORBIDDEN', 'This hold belongs to another session.');
      }
      if (hold.status === 'completed') {
        throw new BookingError(409, 'HOLD_ALREADY_PAID', 'These seats are already booked.');
      }
      if (hold.status === 'released') {
        throw new BookingError(
          409,
          'HOLD_RELEASED',
          'This hold was released. Please select seats again.'
        );
      }
      if (hold.status === 'expired' || hold.expires_at <= currentTime) {
        throw new BookingError(
          410,
          'HOLD_EXPIRED',
          'Your hold expired before payment was processed. You were not charged.'
        );
      }

      const heldSeats = this.db
        .prepare(
          `SELECT id, price_cents
           FROM seats
           WHERE hold_id = ? AND status = 'held'`
        )
        .all(hold.id) as Array<{ id: string; price_cents: number }>;

      if (heldSeats.length === 0) {
        throw new BookingError(
          410,
          'HOLD_EXPIRED',
          'Held seats are no longer available. You were not charged.'
        );
      }

      showId = hold.show_id;
      expectedSeatCount = heldSeats.length;
      totalCents = heldSeats.reduce((sum, s) => sum + s.price_cents, 0);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    // 2. Charge payment outside the SQLite write lock.
    const { paymentRef } = await this.paymentGateway.charge({
      amountCents: totalCents,
      cardNumber,
      customerName,
    });

    // 3. Finalize booking atomically; void charge if hold expired while payment was in flight.
    const bookingId = `bk_${randomUUID().slice(0, 12)}`;
    const finalizedAt = this.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (idempotencyKey) {
        const existing = this.findBookingByIdempotencyKey(idempotencyKey, params.sessionId);
        if (existing) {
          this.db.exec('COMMIT');
          await this.paymentGateway.voidCharge(paymentRef);
          return existing;
        }
      }

      const hold = this.db
        .prepare('SELECT id, session_id, status, expires_at FROM holds WHERE id = ?')
        .get(params.holdId) as
        | { id: string; session_id: string; status: string; expires_at: number }
        | undefined;

      if (!hold || hold.status !== 'active' || hold.expires_at <= finalizedAt) {
        this.expireStaleHoldsInTx(finalizedAt);
        this.db.exec('COMMIT');
        await this.paymentGateway.voidCharge(paymentRef);
        throw new BookingError(
          410,
          'HOLD_EXPIRED',
          'Your hold expired while processing payment. Your charge was voided and you were not billed.'
        );
      }

      const heldSeats = this.db
        .prepare(
          `SELECT id, section, row_label, seat_number, price_cents
           FROM seats
           WHERE hold_id = ? AND status = 'held'
           ORDER BY row_label ASC, seat_number ASC`
        )
        .all(hold.id) as Array<{
        id: string;
        section: string;
        row_label: string;
        seat_number: number;
        price_cents: number;
      }>;

      if (heldSeats.length !== expectedSeatCount) {
        this.db.exec('ROLLBACK');
        throw new BookingError(
          409,
          'SEATS_LOST',
          'Seat reservation changed during checkout. Your charge was voided.'
        );
      }

      this.db
        .prepare(
          `INSERT INTO bookings (id, show_id, hold_id, session_id, customer_name, customer_email, total_cents, payment_ref, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          bookingId,
          showId,
          hold.id,
          params.sessionId,
          customerName,
          customerEmail,
          totalCents,
          paymentRef,
          idempotencyKey,
          finalizedAt
        );

      this.db.prepare(`UPDATE holds SET status = 'completed' WHERE id = ?`).run(hold.id);

      const soldResult = this.db
        .prepare(
          `UPDATE seats
           SET status = 'sold', hold_id = NULL, hold_expires_at = NULL, booking_id = ?
           WHERE hold_id = ? AND status = 'held'`
        )
        .run(bookingId, hold.id);

      if (Number(soldResult.changes) !== expectedSeatCount) {
        throw new BookingError(
          409,
          'BOOKING_CONFLICT',
          'Could not finalize all seats cleanly.'
        );
      }

      this.db.exec('COMMIT');

      return {
        bookingId,
        showId,
        customerName,
        customerEmail,
        totalCents,
        paymentRef,
        createdAt: finalizedAt,
        seats: heldSeats.map((s) => ({
          id: s.id,
          section: s.section,
          rowLabel: s.row_label,
          seatNumber: s.seat_number,
          priceCents: s.price_cents,
        })),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Already committed or rolled back
      }
      if (!(err instanceof BookingError && err.code === 'HOLD_EXPIRED')) {
        await this.paymentGateway.voidCharge(paymentRef);
      }
      throw err;
    }
  }

  private findBookingByIdempotencyKey(key: string, sessionId: string): BookingDTO | null {
    const row = this.db
      .prepare(
        `SELECT id, show_id, session_id, customer_name, customer_email, total_cents, payment_ref, created_at
         FROM bookings
         WHERE idempotency_key = ?`
      )
      .get(key) as
      | {
          id: string;
          show_id: string;
          session_id: string;
          customer_name: string;
          customer_email: string;
          total_cents: number;
          payment_ref: string;
          created_at: number;
        }
      | undefined;

    if (!row) return null;
    if (row.session_id !== sessionId) {
      throw new BookingError(403, 'FORBIDDEN', 'Idempotency key belongs to another session.');
    }

    const seatRows = this.db
      .prepare(
        `SELECT id, section, row_label, seat_number, price_cents
         FROM seats
         WHERE booking_id = ?
         ORDER BY row_label ASC, seat_number ASC`
      )
      .all(row.id) as Array<{
      id: string;
      section: string;
      row_label: string;
      seat_number: number;
      price_cents: number;
    }>;

    return {
      bookingId: row.id,
      showId: row.show_id,
      customerName: row.customer_name,
      customerEmail: row.customer_email,
      totalCents: row.total_cents,
      paymentRef: row.payment_ref,
      createdAt: row.created_at,
      seats: seatRows.map((s) => ({
        id: s.id,
        section: s.section,
        rowLabel: s.row_label,
        seatNumber: s.seat_number,
        priceCents: s.price_cents,
      })),
    };
  }
}
