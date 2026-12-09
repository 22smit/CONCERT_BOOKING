import { useMemo } from 'react';
import type { Seat } from '../types';

interface SeatMapProps {
  seats: Seat[];
  selectedSeatIds: string[];
  activeSection: string;
  onSectionChange: (section: string) => void;
  onToggleSeat: (seat: Seat) => void;
  disabledSelection: boolean;
}

const SECTION_ORDER = ['VIP Floor', 'Lower Bowl', 'Upper Balcony'];

export function SeatMap({
  seats,
  selectedSeatIds,
  activeSection,
  onSectionChange,
  onToggleSeat,
  disabledSelection,
}: SeatMapProps) {
  const selectedSet = useMemo(() => new Set(selectedSeatIds), [selectedSeatIds]);

  const sections = useMemo(() => {
    const grouped = new Map<
      string,
      {
        name: string;
        priceCents: number;
        rows: Array<{ rowLabel: string; seats: Seat[] }>;
      }
    >();

    for (const seat of seats) {
      let sec = grouped.get(seat.section);
      if (!sec) {
        sec = { name: seat.section, priceCents: seat.priceCents, rows: [] };
        grouped.set(seat.section, sec);
      }

      let row = sec.rows.find((r) => r.rowLabel === seat.rowLabel);
      if (!row) {
        row = { rowLabel: seat.rowLabel, seats: [] };
        sec.rows.push(row);
      }
      row.seats.push(seat);
    }

    return SECTION_ORDER.map((name) => grouped.get(name)).filter(
      (s): s is NonNullable<typeof s> => Boolean(s)
    );
  }, [seats]);

  const visibleSections =
    activeSection === 'ALL'
      ? sections
      : sections.filter((s) => s.name === activeSection);

  return (
    <section className="card seat-map-card" aria-label="Venue seat map">
      <div className="seat-map-toolbar">
        <div className="section-tabs" role="tablist" aria-label="Filter by section">
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'ALL'}
            className={`tab-btn ${activeSection === 'ALL' ? 'is-active' : ''}`}
            onClick={() => onSectionChange('ALL')}
          >
            All Sections
          </button>
          {sections.map((sec) => (
            <button
              key={sec.name}
              type="button"
              role="tab"
              aria-selected={activeSection === sec.name}
              className={`tab-btn ${activeSection === sec.name ? 'is-active' : ''}`}
              onClick={() => onSectionChange(sec.name)}
            >
              {sec.name} (${(sec.priceCents / 100).toFixed(0)})
            </button>
          ))}
        </div>

        <div className="legend" aria-label="Seat status legend">
          <span className="legend-item">
            <span className="legend-swatch swatch-available" />
            Available
          </span>
          <span className="legend-item">
            <span className="legend-swatch swatch-selected" />
            Selected
          </span>
          <span className="legend-item">
            <span className="legend-swatch swatch-mine" />
            Your Hold
          </span>
          <span className="legend-item">
            <span className="legend-swatch swatch-held" />
            Held
          </span>
          <span className="legend-item">
            <span className="legend-swatch swatch-sold" />
            Sold
          </span>
        </div>
      </div>

      <div className="stage-banner" aria-hidden="true">
        <div className="stage-arc" />
        <span>MAIN STAGE</span>
      </div>

      <div className="sections-stack">
        {visibleSections.map((sec) => (
          <div key={sec.name} className="venue-section">
            <div className="section-heading">
              <h3>{sec.name}</h3>
              <span className="section-price">
                ${(sec.priceCents / 100).toFixed(2)} / seat
              </span>
            </div>

            <div className="rows-list">
              {sec.rows.map((row) => {
                const midpoint = Math.floor(row.seats.length / 2);
                const leftSeats = row.seats.slice(0, midpoint);
                const rightSeats = row.seats.slice(midpoint);

                return (
                  <div key={row.rowLabel} className="seat-row">
                    <span className="row-label" aria-hidden="true">
                      {row.rowLabel}
                    </span>

                    <div className="row-seats">
                      <div className="seat-half">
                        {leftSeats.map((seat) => (
                          <SeatButton
                            key={seat.id}
                            seat={seat}
                            isSelected={selectedSet.has(seat.id)}
                            disabledSelection={disabledSelection}
                            onToggle={onToggleSeat}
                          />
                        ))}
                      </div>

                      <div className="aisle-gap" aria-hidden="true" />

                      <div className="seat-half">
                        {rightSeats.map((seat) => (
                          <SeatButton
                            key={seat.id}
                            seat={seat}
                            isSelected={selectedSet.has(seat.id)}
                            disabledSelection={disabledSelection}
                            onToggle={onToggleSeat}
                          />
                        ))}
                      </div>
                    </div>

                    <span className="row-label" aria-hidden="true">
                      {row.rowLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

interface SeatButtonProps {
  seat: Seat;
  isSelected: boolean;
  disabledSelection: boolean;
  onToggle: (seat: Seat) => void;
}

function SeatButton({
  seat,
  isSelected,
  disabledSelection,
  onToggle,
}: SeatButtonProps) {
  let stateClass = 'seat-available';
  let statusText = 'Available';
  let isDisabled = false;

  if (seat.status === 'sold') {
    stateClass = 'seat-sold';
    statusText = 'Sold';
    isDisabled = true;
  } else if (seat.heldByMe) {
    stateClass = 'seat-mine';
    statusText = 'Held by you';
    isDisabled = true;
  } else if (seat.status === 'held') {
    stateClass = 'seat-held';
    statusText = 'Held by another buyer';
    isDisabled = true;
  } else if (isSelected) {
    stateClass = 'seat-selected';
    statusText = 'Selected';
  } else if (disabledSelection) {
    isDisabled = true;
  }

  return (
    <button
      type="button"
      className={`seat-btn ${stateClass}`}
      disabled={isDisabled}
      onClick={() => onToggle(seat)}
      title={`${seat.section} · Row ${seat.rowLabel}, Seat ${seat.seatNumber} — $${(
        seat.priceCents / 100
      ).toFixed(2)} (${statusText})`}
      aria-label={`${seat.section} Row ${seat.rowLabel} Seat ${seat.seatNumber}, ${statusText}, $${(
        seat.priceCents / 100
      ).toFixed(2)}`}
      aria-pressed={isSelected}
    >
      {seat.seatNumber}
    </button>
  );
}
