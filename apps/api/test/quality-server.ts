import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json, Router } from 'express';
import { qualityProviders } from './quality-providers';

async function start() {
  const env = process.env;
  if (
    env.NODE_ENV !== 'test' ||
    env.QUALITY_032 !== 'true' ||
    !/^postgresql:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d+\/quality032$/.test(
      env.DATABASE_URL ?? '',
    ) ||
    !/^redis:\/\/127\.0\.0\.1:\d+\/1$/.test(env.REDIS_URL ?? '') ||
    !env.NODE_OPTIONS?.includes('node-network-guard.cjs')
  ) {
    throw Error('Disposable quality stack required');
  }
  const { AppModule } = await import('../src/app.module');
  const { HttpExceptionFilter } = await import('../src/common/filters/http-exception.filter');
  const { DuffelSearchAdapter } = await import('../src/supplier/search/duffel-search.adapter');
  const { DuffelOrderAdapter } = await import('../src/supplier/order/duffel-order.adapter');
  const { DuffelAncillaryAdapter } =
    await import('../src/supplier/ancillary/duffel-ancillary.adapter');
  const { StripeService } = await import('../src/common/stripe.service');
  const { PrismaService } = await import('../src/prisma/prisma.service');
  const providers = qualityProviders();
  const fixture = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DuffelSearchAdapter)
    .useValue(providers.search)
    .overrideProvider(DuffelOrderAdapter)
    .useValue(providers.order)
    .overrideProvider(DuffelAncillaryAdapter)
    .useValue({
      async getCatalogData(id: string) {
        return [[], { ...(await providers.search.getOffer(id)), available_services: [] }];
      },
    })
    .overrideProvider(StripeService)
    .useValue(providers.stripe)
    .compile();
  const db = fixture.get(PrismaService);
  const app = fixture.createNestApplication({ rawBody: true, logger: false });
  app.enableCors({ origin: env.FRONTEND_URL, credentials: true });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.setGlobalPrefix('api', { exclude: ['health'] });
  app.useGlobalFilters(new HttpExceptionFilter());
  app.enableShutdownHooks();
  // A top-level jsonParser makes Nest skip its own parser, including raw webhook bodies.
  const control = Router();
  control.get('/evidence', (_req, res) => {
    res.json(providers.evidence);
  });
  control.get('/ready', (_req, res) => {
    void db.$queryRaw`SELECT 1`.then(
      () => res.sendStatus(200),
      () => res.sendStatus(503),
    );
  });
  control.post('/mode', json({ limit: '1kb' }), (req, res) => {
    res.sendStatus(providers.setMode(req.body?.mode) ? 204 : 400);
  });
  app.use('/test/quality', control);
  await app.listen(3001, '127.0.0.1');
}

void start().catch((error: unknown) => {
  console.error('Quality API startup failed', error instanceof Error ? error.name : 'unknown');
  process.exit(1);
});
