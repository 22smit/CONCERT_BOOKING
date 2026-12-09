import assert from 'node:assert/strict';
import { once } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { BookingError, BookingService } from '../server/bookingService.ts';
import { createDatabase } from '../server/db.ts';
import { createAppServer } from '../server/index.ts';

async function startTestServer(holdTtlMs = 5000) {
  const instance = createAppServer({
    dbPath: ':memory:',
    holdTtlMs,
    reaperIntervalMs: 50,
  });
  const httpServer = instance.app.listen(0);
  await once(httpServer, 'listening');
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    instance,
    close: async () => {
      instance.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe('Concert Seat Booking Service', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  it('lists seeded venue seats and transitions them through hold -> release -> available', async () => {
    const srv = await startTestServer();
    cleanups.push(srv.close);

    const initialRes = await fetch(`${srv.baseUrl}/api/show`, {
      headers: { 'X-Session-Id': 'user-a' },
    });
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.seats.length, 120);
    assert.equal(initial.seats.every((s: { status: string }) => s.status === 'available'), true);

    const holdRes = await fetch(`${srv.baseUrl}/api/holds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Id': 'user-a',
      },
      body: JSON.stringify({ seatIds: ['VIP-A-1', 'VIP-A-2'] }),
    });
    assert.equal(holdRes.status, 201);
    const hold = await holdRes.json();
    assert.equal(hold.seats.length, 2);
    assert.equal(hold.totalCents, 37000);

    // Another user sees those seats as held (not heldByMe)
    const otherViewRes = await fetch(`${srv.baseUrl}/api/show`, {
      headers: { 'X-Session-Id': 'user-b' },
    });
    const otherView = await otherViewRes.json();
    const vip1 = otherView.seats.find((s: { id: string }) => s.id === 'VIP-A-1');
    assert.equal(vip1.status, 'held');
    assert.equal(vip1.heldByMe, false);

    // Releasing the hold returns seats to sale
    const relRes = await fetch(`${srv.baseUrl}/api/holds/${hold.holdId}`, {
      method: 'DELETE',
      headers: { 'X-Session-Id': 'user-a' },
    });
    assert.equal(relRes.status, 200);

    const afterRelRes = await fetch(`${srv.baseUrl}/api/show`, {
      headers: { 'X-Session-Id': 'user-b' },
    });
    const afterRel = await afterRelRes.json();
    const vip1After = afterRel.seats.find((s: { id: string }) => s.id === 'VIP-A-1');
    assert.equal(vip1After.status, 'available');
  });

  it('guarantees at most one winner when 50 concurrent requests try for the same seat', async () => {
    const srv = await startTestServer();
    cleanups.push(srv.close);

    const attempts = Array.from({ length: 50 }, (_, idx) =>
      fetch(`${srv.baseUrl}/api/holds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': `racer-${idx}`,
        },
        body: JSON.stringify({ seatIds: ['VIP-A-5'] }),
      }).then(async (res) => ({
        status: res.status,
        session: `racer-${idx}`,
        body: await res.json(),
      }))
    );

    const results = await Promise.all(attempts);
    const winners = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(winners.length, 1);
    assert.equal(conflicts.length, 49);

    // Winner completes payment; nobody else can claim or buy VIP-A-5
    const winner = winners[0];
    const payRes = await fetch(`${srv.baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Id': winner.session,
      },
      body: JSON.stringify({
        holdId: winner.body.holdId,
        customerName: 'Winner User',
        customerEmail: 'winner@example.com',
        cardNumber: '4242424242424242',
        idempotencyKey: 'idem-winner-1',
      }),
    });
    assert.equal(payRes.status, 201);

    const stateRes = await fetch(`${srv.baseUrl}/api/show`, {
      headers: { 'X-Session-Id': winner.session },
    });
    const state = await stateRes.json();
    const vip5 = state.seats.find((s: { id: string }) => s.id === 'VIP-A-5');
    assert.equal(vip5.status, 'sold');
  });

  it('prevents partial holds when one seat in a multi-seat request is unavailable', async () => {
    const srv = await startTestServer();
    cleanups.push(srv.close);

    const firstHold = await fetch(`${srv.baseUrl}/api/holds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Id': 'user-1',
      },
      body: JSON.stringify({ seatIds: ['LB-D-3'] }),
    });
    assert.equal(firstHold.status, 201);

    const secondHold = await fetch(`${srv.baseUrl}/api/holds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Id': 'user-2',
      },
      body: JSON.stringify({ seatIds: ['LB-D-3', 'LB-D-4'] }),
    });
    assert.equal(secondHold.status, 409);
    const errBody = await secondHold.json();
    assert.deepEqual(errBody.error.unavailableSeatIds, ['LB-D-3']);

    // LB-D-4 must remain available (no partial hold leaked)
    const stateRes = await fetch(`${srv.baseUrl}/api/show`, {
      headers: { 'X-Session-Id': 'user-2' },
    });
    const state = await stateRes.json();
    const d4 = state.seats.find((s: { id: string }) => s.id === 'LB-D-4');
    assert.equal(d4.status, 'available');
  });

  it('expires holds automatically and rejects payment for expired holds without charging', async () => {
    let clock = 1_000_000;
    let chargeCount = 0;
    let voidCount = 0;

    const db = createDatabase(':memory:');
    cleanups.push(() => db.close());

    const service = new BookingService(db, {
      holdTtlMs: 2000,
      now: () => clock,
      paymentGateway: {
        async charge() {
          chargeCount++;
          return { paymentRef: `pay_${chargeCount}` };
        },
        async voidCharge() {
          voidCount++;
        },
      },
    });

    const hold = service.createHold({
      sessionId: 'slow-buyer',
      seatIds: ['UB-H-1', 'UB-H-2'],
    });

    // Advance past expiration
    clock += 2500;

    await assert.rejects(
      () =>
        service.payAndBook({
          holdId: hold.holdId,
          sessionId: 'slow-buyer',
          customerName: 'Slow Buyer',
          customerEmail: 'slow@example.com',
          cardNumber: '4242424242424242',
        }),
      (err: unknown) => err instanceof BookingError && err.code === 'HOLD_EXPIRED'
    );

    // Payment gateway was never called because hold expired before charge
    assert.equal(chargeCount, 0);
    assert.equal(voidCount, 0);

    // Another buyer can immediately claim those expired seats
    const nextHold = service.createHold({
      sessionId: 'fast-buyer',
      seatIds: ['UB-H-1', 'UB-H-2'],
    });
    assert.equal(nextHold.seats.length, 2);
  });

  it('voids payment if hold expires while payment gateway is processing', async () => {
    let clock = 1_000_000;
    let chargeCount = 0;
    let voidCount = 0;

    const db = createDatabase(':memory:');
    cleanups.push(() => db.close());

    const service = new BookingService(db, {
      holdTtlMs: 1000,
      now: () => clock,
      paymentGateway: {
        async charge() {
          chargeCount++;
          // Simulate gateway latency pushing past hold expiry
          clock += 1500;
          return { paymentRef: 'pay_inflight' };
        },
        async voidCharge() {
          voidCount++;
        },
      },
    });

    const hold = service.createHold({
      sessionId: 'edge-buyer',
      seatIds: ['VIP-B-1'],
    });

    await assert.rejects(
      () =>
        service.payAndBook({
          holdId: hold.holdId,
          sessionId: 'edge-buyer',
          customerName: 'Edge Buyer',
          customerEmail: 'edge@example.com',
          cardNumber: '4242424242424242',
        }),
      (err: unknown) => err instanceof BookingError && err.code === 'HOLD_EXPIRED'
    );

    assert.equal(chargeCount, 1);
    assert.equal(voidCount, 1);

    const state = service.getShowState('edge-buyer');
    const seat = state.seats.find((s) => s.id === 'VIP-B-1');
    assert.equal(seat?.status, 'available');
  });

  it('handles declined cards without losing the hold and makes confirmed bookings idempotent', async () => {
    const db = createDatabase(':memory:');
    cleanups.push(() => db.close());

    const service = new BookingService(db, { holdTtlMs: 60_000 });
    const hold = service.createHold({
      sessionId: 'retry-buyer',
      seatIds: ['VIP-C-1'],
    });

    // Declined card should fail with 402 and keep hold intact
    await assert.rejects(
      () =>
        service.payAndBook({
          holdId: hold.holdId,
          sessionId: 'retry-buyer',
          customerName: 'Retry Buyer',
          customerEmail: 'retry@example.com',
          cardNumber: '4000000000000002',
          idempotencyKey: 'idem-1',
        }),
      (err: unknown) => err instanceof BookingError && err.code === 'PAYMENT_DECLINED'
    );

    // Retry with valid card succeeds
    const booking1 = await service.payAndBook({
      holdId: hold.holdId,
      sessionId: 'retry-buyer',
      customerName: 'Retry Buyer',
      customerEmail: 'retry@example.com',
      cardNumber: '4242424242424242',
      idempotencyKey: 'idem-2',
    });

    // Idempotent replay with same key returns same booking
    const booking2 = await service.payAndBook({
      holdId: hold.holdId,
      sessionId: 'retry-buyer',
      customerName: 'Retry Buyer',
      customerEmail: 'retry@example.com',
      cardNumber: '4242424242424242',
      idempotencyKey: 'idem-2',
    });
    assert.equal(booking2.bookingId, booking1.bookingId);
    assert.equal(booking2.paymentRef, booking1.paymentRef);

    // Second attempt with a different key cannot double-book
    await assert.rejects(
      () =>
        service.payAndBook({
          holdId: hold.holdId,
          sessionId: 'retry-buyer',
          customerName: 'Retry Buyer',
          customerEmail: 'retry@example.com',
          cardNumber: '4242424242424242',
          idempotencyKey: 'idem-3',
        }),
      (err: unknown) => err instanceof BookingError && err.code === 'HOLD_ALREADY_PAID'
    );
  });
});
