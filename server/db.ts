import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_SHOW_ID = 'show-midnight-horizon';

export function createDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS shows (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      venue TEXT NOT NULL,
      event_date TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS holds (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id),
      session_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'expired', 'released', 'completed')) DEFAULT 'active',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id),
      hold_id TEXT NOT NULL UNIQUE REFERENCES holds(id),
      session_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      payment_ref TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seats (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id),
      section TEXT NOT NULL,
      section_code TEXT NOT NULL,
      row_label TEXT NOT NULL,
      seat_number INTEGER NOT NULL,
      price_cents INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('available', 'held', 'sold')) DEFAULT 'available',
      hold_id TEXT REFERENCES holds(id),
      hold_expires_at INTEGER,
      booking_id TEXT REFERENCES bookings(id)
    );

    CREATE INDEX IF NOT EXISTS idx_seats_show_status ON seats(show_id, status);
    CREATE INDEX IF NOT EXISTS idx_seats_hold_id ON seats(hold_id);
    CREATE INDEX IF NOT EXISTS idx_holds_status_expires ON holds(status, expires_at);
  `);

  seedDefaultShow(db);
  return db;
}

interface SectionConfig {
  section: string;
  sectionCode: string;
  rows: string[];
  seatsPerRow: number;
  priceCents: number;
}

const VENUE_LAYOUT: SectionConfig[] = [
  {
    section: 'VIP Floor',
    sectionCode: 'VIP',
    rows: ['A', 'B', 'C'],
    seatsPerRow: 10,
    priceCents: 18500,
  },
  {
    section: 'Lower Bowl',
    sectionCode: 'LB',
    rows: ['D', 'E', 'F', 'G'],
    seatsPerRow: 12,
    priceCents: 11500,
  },
  {
    section: 'Upper Balcony',
    sectionCode: 'UB',
    rows: ['H', 'J', 'K'],
    seatsPerRow: 14,
    priceCents: 6500,
  },
];

function seedDefaultShow(db: DatabaseSync): void {
  const existing = db
    .prepare('SELECT id FROM shows WHERE id = ?')
    .get(DEFAULT_SHOW_ID);

  if (existing) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO shows (id, title, artist, venue, event_date)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      DEFAULT_SHOW_ID,
      'Midnight Horizon World Tour',
      'The Luminary Collective',
      'Starlight Arena, San Francisco',
      '2027-03-15T20:00:00-07:00'
    );

    const insertSeat = db.prepare(
      `INSERT INTO seats (id, show_id, section, section_code, row_label, seat_number, price_cents, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'available')`
    );

    for (const tier of VENUE_LAYOUT) {
      for (const rowLabel of tier.rows) {
        for (let num = 1; num <= tier.seatsPerRow; num++) {
          const seatId = `${tier.sectionCode}-${rowLabel}-${num}`;
          insertSeat.run(
            seatId,
            DEFAULT_SHOW_ID,
            tier.section,
            tier.sectionCode,
            rowLabel,
            num,
            tier.priceCents
          );
        }
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
