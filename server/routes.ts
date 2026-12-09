import { Router, type NextFunction, type Request, type Response } from 'express';
import { BookingError, type BookingService } from './bookingService.ts';
import type { SeatBroadcaster } from './sse.ts';

function getSessionId(req: Request): string {
  const headerVal = req.header('x-session-id');
  const queryVal = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
  return (headerVal ?? queryVal ?? '').trim();
}

export function createApiRouter(
  bookingService: BookingService,
  broadcaster: SeatBroadcaster
): Router {
  const router = Router();

  router.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  router.get('/events', (req: Request, res: Response) => {
    broadcaster.addClient(res);
    req.on('close', () => {
      res.end();
    });
  });

  router.get('/show', (req: Request, res: Response) => {
    const sessionId = getSessionId(req);
    const state = bookingService.getShowState(sessionId);
    res.json(state);
  });

  router.post('/holds', (req: Request, res: Response) => {
    const sessionId = getSessionId(req) || String(req.body?.sessionId ?? '').trim();
    const rawSeatIds = req.body?.seatIds;

    if (!Array.isArray(rawSeatIds)) {
      throw new BookingError(400, 'INVALID_BODY', 'seatIds must be an array of seat IDs.');
    }

    const seatIds = rawSeatIds.map((id) => String(id));
    const hold = bookingService.createHold({ sessionId, seatIds });

    broadcaster.broadcast('seats_updated', { reason: 'hold_created', holdId: hold.holdId });
    res.status(201).json(hold);
  });

  router.delete('/holds/:holdId', (req: Request, res: Response) => {
    const sessionId = getSessionId(req);
    if (!sessionId) {
      throw new BookingError(400, 'INVALID_SESSION', 'Session ID header is required.');
    }

    bookingService.releaseHold({
      holdId: String(req.params.holdId),
      sessionId,
    });

    broadcaster.broadcast('seats_updated', {
      reason: 'hold_released',
      holdId: req.params.holdId,
    });
    res.json({ ok: true });
  });

  router.post('/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sessionId = getSessionId(req) || String(req.body?.sessionId ?? '').trim();
      if (!sessionId) {
        throw new BookingError(400, 'INVALID_SESSION', 'Session ID is required.');
      }

      const booking = await bookingService.payAndBook({
        holdId: String(req.body?.holdId ?? ''),
        sessionId,
        customerName: String(req.body?.customerName ?? ''),
        customerEmail: String(req.body?.customerEmail ?? ''),
        cardNumber: String(req.body?.cardNumber ?? ''),
        idempotencyKey: req.body?.idempotencyKey
          ? String(req.body.idempotencyKey)
          : undefined,
      });

      broadcaster.broadcast('seats_updated', {
        reason: 'booking_confirmed',
        bookingId: booking.bookingId,
      });
      res.status(201).json(booking);
    } catch (err) {
      next(err);
    }
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BookingError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ?? {}),
        },
      });
      return;
    }

    console.error('Unhandled API error:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong. Please try again.',
      },
    });
  });

  return router;
}
