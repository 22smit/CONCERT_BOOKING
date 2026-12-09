import { CheckCircle2, Ticket } from 'lucide-react';
import type { Booking } from '../types';

interface BookingReceiptProps {
  bookings: Booking[];
}

export function BookingReceipt({ bookings }: BookingReceiptProps) {
  if (bookings.length === 0) return null;

  return (
    <section className="card receipts-card" aria-label="Confirmed tickets">
      <div className="receipts-header">
        <CheckCircle2 size={18} className="text-success" />
        <h3>Your Confirmed Tickets ({bookings.length})</h3>
      </div>

      <div className="receipts-list">
        {bookings.map((booking) => (
          <article key={booking.bookingId} className="receipt-item">
            <div className="receipt-top">
              <div>
                <div className="receipt-id">
                  <Ticket size={14} />
                  <span>{booking.bookingId}</span>
                </div>
                <div className="receipt-buyer">
                  {booking.customerName} · {booking.customerEmail}
                </div>
              </div>
              <div className="receipt-amount">
                ${(booking.totalCents / 100).toFixed(2)}
              </div>
            </div>

            <div className="receipt-seats">
              {booking.seats.map((seat) => (
                <span key={seat.id} className="ticket-badge">
                  {seat.section} · Row {seat.rowLabel} Seat {seat.seatNumber}
                </span>
              ))}
            </div>

            <div className="receipt-meta">
              <span>Ref: {booking.paymentRef}</span>
              <span>{new Date(booking.createdAt).toLocaleTimeString()}</span>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
