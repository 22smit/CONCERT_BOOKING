import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Clock, CreditCard, Lock, Ticket, Trash2 } from 'lucide-react';
import type { Hold, Seat } from '../types';

interface CheckoutPanelProps {
  selectedSeats: Seat[];
  activeHold: Hold | null;
  serverOffsetMs: number;
  holdTtlSeconds: number;
  maxSeatsPerHold: number;
  isHolding: boolean;
  isReleasing: boolean;
  isPaying: boolean;
  onClearSelection: () => void;
  onRemoveSeat: (seatId: string) => void;
  onHoldSeats: () => void;
  onReleaseHold: () => void;
  onPay: (payload: {
    customerName: string;
    customerEmail: string;
    cardNumber: string;
    idempotencyKey: string;
  }) => Promise<void>;
  onHoldExpiredLocally: () => void;
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatCardNumber(value: string): string {
  const digits = value.replace(/\D/g, '').slice(0, 16);
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function formatCountdown(msRemaining: number): string {
  const totalSeconds = Math.max(0, Math.ceil(msRemaining / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function CheckoutPanel({
  selectedSeats,
  activeHold,
  serverOffsetMs,
  holdTtlSeconds,
  maxSeatsPerHold,
  isHolding,
  isReleasing,
  isPaying,
  onClearSelection,
  onRemoveSeat,
  onHoldSeats,
  onReleaseHold,
  onPay,
  onHoldExpiredLocally,
}: CheckoutPanelProps) {
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [cardNumber, setCardNumber] = useState('');
  const [formErrors, setFormErrors] = useState<{
    name?: string;
    email?: string;
    card?: string;
  }>({});

  const [msRemaining, setMsRemaining] = useState<number>(0);
  const expiredNotifiedRef = useRef<string | null>(null);
  const idempotencyRef = useRef<{ holdId: string; key: string } | null>(null);

  if (activeHold && idempotencyRef.current?.holdId !== activeHold.holdId) {
    idempotencyRef.current = {
      holdId: activeHold.holdId,
      key: `idem_${crypto.randomUUID()}`,
    };
  }

  useEffect(() => {
    if (!activeHold) {
      setMsRemaining(0);
      return;
    }

    const updateTick = () => {
      const estimatedServerNow = Date.now() + serverOffsetMs;
      const remaining = activeHold.expiresAt - estimatedServerNow;
      setMsRemaining(Math.max(0, remaining));

      if (remaining <= 0 && expiredNotifiedRef.current !== activeHold.holdId) {
        expiredNotifiedRef.current = activeHold.holdId;
        onHoldExpiredLocally();
      }
    };

    updateTick();
    const timer = setInterval(updateTick, 250);
    return () => clearInterval(timer);
  }, [activeHold, serverOffsetMs, onHoldExpiredLocally]);

  const validateAndSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeHold || isPaying) return;

    const nextErrors: { name?: string; email?: string; card?: string } = {};
    if (!customerName.trim()) {
      nextErrors.name = 'Enter your full name.';
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim())) {
      nextErrors.email = 'Enter a valid email address.';
    }
    const digits = cardNumber.replace(/\D/g, '');
    if (digits.length < 12 || digits.length > 19) {
      nextErrors.card = 'Enter a valid 12–19 digit card number.';
    }

    setFormErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    await onPay({
      customerName: customerName.trim(),
      customerEmail: customerEmail.trim(),
      cardNumber: digits,
      idempotencyKey:
        idempotencyRef.current?.key ?? `idem_${crypto.randomUUID()}`,
    });
  };

  if (activeHold) {
    const isUrgent = msRemaining > 0 && msRemaining <= 30_000;

    return (
      <aside className="card checkout-card" aria-label="Active seat hold checkout">
        <div className={`hold-timer-banner ${isUrgent ? 'is-urgent' : ''}`}>
          <div className="hold-timer-left">
            <Clock size={18} />
            <div>
              <div className="hold-timer-label">Seats Reserved</div>
              <div className="hold-timer-sub">
                Complete payment before timer runs out
              </div>
            </div>
          </div>
          <div className="hold-countdown" aria-live="polite">
            {formatCountdown(msRemaining)}
          </div>
        </div>

        <div className="checkout-section">
          <div className="checkout-section-header">
            <h3>Held Seats ({activeHold.seats.length})</h3>
            <button
              type="button"
              className="btn-link"
              onClick={onReleaseHold}
              disabled={isReleasing || isPaying}
            >
              {isReleasing ? 'Releasing...' : 'Release hold'}
            </button>
          </div>

          <ul className="selected-seats-list">
            {activeHold.seats.map((seat) => (
              <li key={seat.id} className="selected-seat-item">
                <div>
                  <span className="seat-pill">{seat.id}</span>
                  <span className="seat-meta">
                    {seat.section} · Row {seat.rowLabel}, Seat {seat.seatNumber}
                  </span>
                </div>
                <span className="seat-price">{formatMoney(seat.priceCents)}</span>
              </li>
            ))}
          </ul>

          <div className="total-row">
            <span>Total due</span>
            <strong>{formatMoney(activeHold.totalCents)}</strong>
          </div>
        </div>

        <form className="checkout-form" onSubmit={validateAndSubmit} noValidate>
          <h3>
            <CreditCard size={17} /> Payment Details
          </h3>

          <div className="field">
            <label htmlFor="customerName">Full Name</label>
            <input
              id="customerName"
              type="text"
              autoComplete="name"
              placeholder="Alex Rivera"
              value={customerName}
              onChange={(e) => {
                setCustomerName(e.target.value);
                if (formErrors.name) setFormErrors((f) => ({ ...f, name: undefined }));
              }}
              disabled={isPaying}
            />
            {formErrors.name && <p className="field-error">{formErrors.name}</p>}
          </div>

          <div className="field">
            <label htmlFor="customerEmail">Email for E-Tickets</label>
            <input
              id="customerEmail"
              type="email"
              autoComplete="email"
              placeholder="alex@example.com"
              value={customerEmail}
              onChange={(e) => {
                setCustomerEmail(e.target.value);
                if (formErrors.email) setFormErrors((f) => ({ ...f, email: undefined }));
              }}
              disabled={isPaying}
            />
            {formErrors.email && <p className="field-error">{formErrors.email}</p>}
          </div>

          <div className="field">
            <label htmlFor="cardNumber">Card Number (Simulated)</label>
            <input
              id="cardNumber"
              type="text"
              inputMode="numeric"
              autoComplete="cc-number"
              placeholder="4242 4242 4242 4242"
              value={cardNumber}
              onChange={(e) => {
                setCardNumber(formatCardNumber(e.target.value));
                if (formErrors.card) setFormErrors((f) => ({ ...f, card: undefined }));
              }}
              disabled={isPaying}
            />
            <p className="field-hint">
              Any 16-digit card succeeds; ending in <code>0002</code> simulates a declined card.
            </p>
            {formErrors.card && <p className="field-error">{formErrors.card}</p>}
          </div>

          <button
            type="submit"
            className="btn-primary btn-full"
            disabled={isPaying || isReleasing || msRemaining <= 0}
          >
            <Lock size={16} />
            {isPaying
              ? 'Processing Payment...'
              : `Pay ${formatMoney(activeHold.totalCents)} & Confirm`}
          </button>
        </form>
      </aside>
    );
  }

  const selectedTotal = selectedSeats.reduce((sum, s) => sum + s.priceCents, 0);

  return (
    <aside className="card checkout-card" aria-label="Seat selection summary">
      <div className="checkout-section-header">
        <h3>
          <Ticket size={18} /> Selected Seats ({selectedSeats.length}/{maxSeatsPerHold})
        </h3>
        {selectedSeats.length > 0 && (
          <button
            type="button"
            className="btn-link"
            onClick={onClearSelection}
            disabled={isHolding}
          >
            Clear all
          </button>
        )}
      </div>

      {selectedSeats.length === 0 ? (
        <div className="empty-selection">
          <p>Click available seats on the venue map to begin.</p>
          <p className="empty-sub">
            Once held, seats are locked exclusively for you for{' '}
            {Math.round(holdTtlSeconds / 60)} minute
            {Math.round(holdTtlSeconds / 60) === 1 ? '' : 's'} while you pay.
          </p>
        </div>
      ) : (
        <>
          <ul className="selected-seats-list">
            {selectedSeats.map((seat) => (
              <li key={seat.id} className="selected-seat-item">
                <div>
                  <span className="seat-pill">{seat.id}</span>
                  <span className="seat-meta">
                    {seat.section} · Row {seat.rowLabel}, Seat {seat.seatNumber}
                  </span>
                </div>
                <div className="seat-item-actions">
                  <span className="seat-price">{formatMoney(seat.priceCents)}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => onRemoveSeat(seat.id)}
                    aria-label={`Remove ${seat.id}`}
                    disabled={isHolding}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <div className="total-row">
            <span>Subtotal</span>
            <strong>{formatMoney(selectedTotal)}</strong>
          </div>

          <button
            type="button"
            className="btn-primary btn-full"
            onClick={onHoldSeats}
            disabled={isHolding}
          >
            <Clock size={16} />
            {isHolding
              ? 'Reserving Seats...'
              : `Hold ${selectedSeats.length} Seat${selectedSeats.length === 1 ? '' : 's'} (${Math.round(holdTtlSeconds / 60)} min)`}
          </button>
        </>
      )}
    </aside>
  );
}
