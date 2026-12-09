import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Calendar, CheckCircle2, MapPin, Music2, Wifi, WifiOff } from 'lucide-react';
import {
  ApiRequestError,
  confirmBooking,
  createHold,
  fetchShowState,
  releaseHold,
  subscribeToSeatEvents,
} from './api';
import { BookingReceipt } from './components/BookingReceipt';
import { CheckoutPanel } from './components/CheckoutPanel';
import { SeatMap } from './components/SeatMap';
import type { Seat, ShowState } from './types';

export function App() {
  const [showState, setShowState] = useState<ShowState | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [selectedSeatIds, setSelectedSeatIds] = useState<string[]>([]);
  const [activeSection, setActiveSection] = useState('ALL');
  const [isLoading, setIsLoading] = useState(true);
  const [isLive, setIsLive] = useState(false);

  const [isHolding, setIsHolding] = useState(false);
  const [isReleasing, setIsReleasing] = useState(false);
  const [isPaying, setIsPaying] = useState(false);

  const [alert, setAlert] = useState<{
    type: 'error' | 'info' | 'success';
    message: string;
  } | null>(null);

  const syncShowState = useCallback(async () => {
    try {
      const data = await fetchShowState();
      setShowState(data);
      setServerOffsetMs(data.serverTime - Date.now());

      const availableIds = new Set(
        data.seats.filter((s) => s.status === 'available').map((s) => s.id)
      );
      setSelectedSeatIds((prev) => prev.filter((id) => availableIds.has(id)));
      setIsLoading(false);
    } catch (err) {
      setIsLoading(false);
      setAlert({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Unable to load concert seating.',
      });
    }
  }, []);

  useEffect(() => {
    void syncShowState();
    const unsubscribe = subscribeToSeatEvents(
      () => {
        void syncShowState();
      },
      (connected) => {
        setIsLive(connected);
      }
    );
    return unsubscribe;
  }, [syncShowState]);

  const counts = useMemo(() => {
    if (!showState) return { available: 0, held: 0, sold: 0 };
    let available = 0;
    let held = 0;
    let sold = 0;
    for (const seat of showState.seats) {
      if (seat.status === 'available') available++;
      else if (seat.status === 'held') held++;
      else sold++;
    }
    return { available, held, sold };
  }, [showState]);

  const selectedSeats = useMemo(() => {
    if (!showState) return [];
    const selectedSet = new Set(selectedSeatIds);
    return showState.seats.filter(
      (s) => selectedSet.has(s.id) && s.status === 'available'
    );
  }, [showState, selectedSeatIds]);

  const handleToggleSeat = (seat: Seat) => {
    if (!showState || showState.activeHold || seat.status !== 'available') return;

    setAlert(null);
    setSelectedSeatIds((prev) => {
      if (prev.includes(seat.id)) {
        return prev.filter((id) => id !== seat.id);
      }
      if (prev.length >= showState.maxSeatsPerHold) {
        setAlert({
          type: 'info',
          message: `You can select up to ${showState.maxSeatsPerHold} seats per booking.`,
        });
        return prev;
      }
      return [...prev, seat.id];
    });
  };

  const handleHoldSeats = async () => {
    if (selectedSeats.length === 0 || isHolding) return;
    setIsHolding(true);
    setAlert(null);

    try {
      await createHold(selectedSeats.map((s) => s.id));
      setSelectedSeatIds([]);
      await syncShowState();
    } catch (err) {
      if (err instanceof ApiRequestError && err.unavailableSeatIds.length > 0) {
        const taken = new Set(err.unavailableSeatIds);
        setSelectedSeatIds((prev) => prev.filter((id) => !taken.has(id)));
      }
      setAlert({
        type: 'error',
        message: err instanceof Error ? err.message : 'Could not hold selected seats.',
      });
      await syncShowState();
    } finally {
      setIsHolding(false);
    }
  };

  const handleReleaseHold = async () => {
    if (!showState?.activeHold || isReleasing) return;
    setIsReleasing(true);
    setAlert(null);

    try {
      await releaseHold(showState.activeHold.holdId);
      await syncShowState();
      setAlert({
        type: 'info',
        message: 'Hold released. Your seats are back on sale.',
      });
    } catch (err) {
      setAlert({
        type: 'error',
        message: err instanceof Error ? err.message : 'Could not release hold.',
      });
      await syncShowState();
    } finally {
      setIsReleasing(false);
    }
  };

  const handlePay = async (payload: {
    customerName: string;
    customerEmail: string;
    cardNumber: string;
    idempotencyKey: string;
  }) => {
    if (!showState?.activeHold || isPaying) return;
    setIsPaying(true);
    setAlert(null);

    try {
      const booking = await confirmBooking({
        holdId: showState.activeHold.holdId,
        ...payload,
      });
      await syncShowState();
      setAlert({
        type: 'success',
        message: `Tickets confirmed! Booking ${booking.bookingId} (${booking.seats
          .map((s) => s.id)
          .join(', ')}) is ready.`,
      });
    } catch (err) {
      setAlert({
        type: 'error',
        message: err instanceof Error ? err.message : 'Payment failed. Please retry.',
      });
      await syncShowState();
    } finally {
      setIsPaying(false);
    }
  };

  const handleHoldExpiredLocally = useCallback(() => {
    setAlert({
      type: 'info',
      message: 'Your seat hold expired and the seats were returned to sale.',
    });
    void syncShowState();
  }, [syncShowState]);

  if (isLoading) {
    return (
      <div className="loading-shell">
        <div className="spinner" />
        <p>Loading venue seating...</p>
      </div>
    );
  }

  if (!showState) {
    return (
      <div className="loading-shell">
        <p>{alert?.message ?? 'Could not connect to the booking service.'}</p>
        <button type="button" className="btn-primary" onClick={() => void syncShowState()}>
          Retry
        </button>
      </div>
    );
  }

  const formattedDate = new Date(showState.show.eventDate).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="header-inner">
          <div className="show-brand">
            <div className="brand-badge">
              <Music2 size={20} />
            </div>
            <div>
              <h1>{showState.show.title}</h1>
              <div className="show-meta">
                <span>{showState.show.artist}</span>
                <span className="dot">•</span>
                <span>
                  <MapPin size={14} /> {showState.show.venue}
                </span>
                <span className="dot">•</span>
                <span>
                  <Calendar size={14} /> {formattedDate}
                </span>
              </div>
            </div>
          </div>

          <div className="header-stats">
            <div className="stat-chip">
              <span className="stat-value text-available">{counts.available}</span>
              <span className="stat-label">Available</span>
            </div>
            <div className="stat-chip">
              <span className="stat-value text-held">{counts.held}</span>
              <span className="stat-label">Held</span>
            </div>
            <div className="stat-chip">
              <span className="stat-value text-sold">{counts.sold}</span>
              <span className="stat-label">Sold</span>
            </div>
            <div
              className={`live-pill ${isLive ? 'is-online' : 'is-offline'}`}
              title={isLive ? 'Connected to live seat updates' : 'Reconnecting to live updates'}
            >
              {isLive ? <Wifi size={14} /> : <WifiOff size={14} />}
              <span>{isLive ? 'Live' : 'Syncing'}</span>
            </div>
          </div>
        </div>
      </header>

      <main className="main-content">
        {alert && (
          <div className={`alert-banner alert-${alert.type}`} role="alert">
            <div className="alert-left">
              {alert.type === 'success' ? (
                <CheckCircle2 size={18} />
              ) : (
                <AlertCircle size={18} />
              )}
              <span>{alert.message}</span>
            </div>
            <button
              type="button"
              className="alert-dismiss"
              onClick={() => setAlert(null)}
              aria-label="Dismiss message"
            >
              ×
            </button>
          </div>
        )}

        <div className="booking-grid">
          <SeatMap
            seats={showState.seats}
            selectedSeatIds={selectedSeatIds}
            activeSection={activeSection}
            onSectionChange={setActiveSection}
            onToggleSeat={handleToggleSeat}
            disabledSelection={Boolean(showState.activeHold)}
          />

          <div className="side-column">
            <CheckoutPanel
              selectedSeats={selectedSeats}
              activeHold={showState.activeHold}
              serverOffsetMs={serverOffsetMs}
              holdTtlSeconds={showState.holdTtlSeconds}
              maxSeatsPerHold={showState.maxSeatsPerHold}
              isHolding={isHolding}
              isReleasing={isReleasing}
              isPaying={isPaying}
              onClearSelection={() => setSelectedSeatIds([])}
              onRemoveSeat={(id) =>
                setSelectedSeatIds((prev) => prev.filter((item) => item !== id))
              }
              onHoldSeats={() => void handleHoldSeats()}
              onReleaseHold={() => void handleReleaseHold()}
              onPay={handlePay}
              onHoldExpiredLocally={handleHoldExpiredLocally}
            />

            <BookingReceipt bookings={showState.bookings} />
          </div>
        </div>
      </main>
    </div>
  );
}
