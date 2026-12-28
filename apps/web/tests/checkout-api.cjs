// Run from apps/api with its ts-node and path aliases. Only these two real
// controllers are registered. No database, payment or supplier module starts.
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const api = createRequire(resolve('package.json'));
const { Test } = api('@nestjs/testing');
const { ValidationPipe, ForbiddenException } = api('@nestjs/common');
const { BookingHandoffController } = api('./src/chat-handoff/booking-handoff.controller');
const { ChatHandoffService } = api('./src/chat-handoff/chat-handoff.service');
const { BookingIntentController } = api('./src/booking-intent/booking-intent.controller');
const { BookingIntentService } = api('./src/booking-intent/booking-intent.service');
const { JwtAuthGuard } = api('./src/auth/guards/jwt-auth.guard');
const { HandoffFastFailGuard } = api('./src/booking-intent/guards/handoff-fast-fail.guard');

async function start() {
  const calls = [];
  const accepted = new Set();
  let revisedIntent;
  const moduleRef = await Test.createTestingModule({
    controllers: [BookingHandoffController, BookingIntentController],
    providers: [
      {
        provide: ChatHandoffService,
        useValue: {
          resolveSafe(token) {
            accepted.add(token);
            return {
              offer: {
                airline: 'Fixture Air',
                origin: 'SGN',
                destination: 'HAN',
                departureAt: '2030-01-01T12:00:00Z',
                arrivalAt: '2030-01-01T14:00:00Z',
                price: '125.00',
                currency: 'USD',
                adults: 1,
                children: 0,
                infants: 0,
              },
              passengers: [{ id: 'pas_001', type: 'ADULT' }],
            };
          },
        },
      },
      {
        provide: BookingIntentService,
        useValue: {
          getAdvisoryReadiness(user, dto) {
            if (!accepted.has(dto.handoffToken)) throw new ForbiddenException();
            if (dto.passengers[0].source.type === 'inline')
              return { scope: 'DOMESTIC', ready: true };
            return { scope: 'DOMESTIC' };
          },
          createIntent(user, dto) {
            if (!accepted.delete(dto.handoffToken)) throw new ForbiddenException();
            if (dto.passengers[0].source.type === 'inline') {
              revisedIntent = {
                intentId: '22222222-2222-4222-8222-222222222222',
                status: 'PENDING',
                priceChanged: true,
                confirmedPrice: 150,
                currency: 'USD',
                intentExpiresAt: new Date(Date.now() + 600000).toISOString(),
              };
              return revisedIntent;
            }
            return { intentId: 'fixture-intent' };
          },
          getIntent(user, id) {
            if (user !== 'fixture-traveler' || revisedIntent?.intentId !== id) {
              throw new ForbiddenException();
            }
            return revisedIntent;
          },
        },
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate(context) {
        const request = context.switchToHttp().getRequest();
        calls.push(request.path);
        request.user = { id: 'fixture-traveler' };
        return request.headers.authorization === 'Bearer checkout-fixture';
      },
    })
    .overrideGuard(HandoffFastFailGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
  );
  const http = app.getHttpAdapter();
  http.get('/observations', (_req, res) => res.json({ calls, outstanding: accepted.size }));
  // Playwright reuses this loopback server across serial cases, including retries.
  http.post('/reset', (_req, res) => {
    calls.length = 0;
    accepted.clear();
    revisedIntent = undefined;
    res.status(204).end();
  });
  http.post('/api/auth/login', (_req, res) =>
    res.json({
      token: 'checkout-fixture',
      user: { id: 'fixture-traveler', email: 'traveler@example.test' },
    }),
  );
  await app.listen(3411, '127.0.0.1');
}

void start();
