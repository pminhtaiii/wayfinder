import { Test, TestingModule } from '@nestjs/testing';
import Stripe from 'stripe';
import { StripeService } from './stripe.service';
import { StripePaymentAdapter } from './stripe-payment.adapter';
import { StripeModule } from './stripe.module';
import {
  PAYMENT_GATEWAY_PORT,
  PaymentGatewayPort,
  PortInvocationControl,
} from '@/payment-fulfillment/ports';
import {
  BoundedSemaphore,
  AdmissionQueueFullException,
  AdmissionTimeoutException,
} from '@/payment-fulfillment/utils/bounded-semaphore';
import { buildMockPaymentIntent } from './stripe-test-fixtures';

describe('StripePaymentAdapter', () => {
  let stripeService: jest.Mocked<StripeService>;
  let adapter: StripePaymentAdapter;

  const createControl = (beforeInvokeImpl?: () => Promise<void>): PortInvocationControl => ({
    beforeInvoke: beforeInvokeImpl
      ? jest.fn().mockImplementation(beforeInvokeImpl)
      : jest.fn().mockResolvedValue(undefined),
  });

  beforeEach(() => {
    stripeService = {
      retrievePaymentIntent: jest.fn(),
      capturePaymentIntent: jest.fn(),
      cancelPaymentIntent: jest.fn(),
    } as unknown as jest.Mocked<StripeService>;

    adapter = new StripePaymentAdapter(stripeService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('Semaphore Configuration & Defaults', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('initializes with default semaphore parameters (20, 100, 5000) when env vars are absent', () => {
      delete process.env.STRIPE_ADMISSION_ACTIVE_LIMIT;
      delete process.env.STRIPE_ADMISSION_QUEUE_LIMIT;
      delete process.env.STRIPE_ADMISSION_TIMEOUT_MS;

      const defaultAdapter = new StripePaymentAdapter(stripeService);
      const sem = defaultAdapter.semaphore;

      expect(sem.activeLimit).toBe(20);
      expect(sem.queueLimit).toBe(100);
      expect(sem.timeoutMs).toBe(5000);
    });

    it('configures semaphore limits from environment variables when provided', () => {
      process.env.STRIPE_ADMISSION_ACTIVE_LIMIT = '5';
      process.env.STRIPE_ADMISSION_QUEUE_LIMIT = '15';
      process.env.STRIPE_ADMISSION_TIMEOUT_MS = '2500';

      const configuredAdapter = new StripePaymentAdapter(stripeService);
      const sem = configuredAdapter.semaphore;

      expect(sem.activeLimit).toBe(5);
      expect(sem.queueLimit).toBe(15);
      expect(sem.timeoutMs).toBe(2500);
    });

    it('accepts an injected BoundedSemaphore instance via constructor', () => {
      const customSem = new BoundedSemaphore(3, 7, 1200);
      const customAdapter = new StripePaymentAdapter(stripeService, customSem);

      expect(customAdapter.semaphore).toBe(customSem);
      expect(customAdapter.semaphore.activeLimit).toBe(3);
    });

    it.each([
      ['STRIPE_ADMISSION_ACTIVE_LIMIT', '5workers'],
      ['STRIPE_ADMISSION_ACTIVE_LIMIT', '2.5'],
      ['STRIPE_ADMISSION_ACTIVE_LIMIT', '-1'],
      ['STRIPE_ADMISSION_ACTIVE_LIMIT', '0'],
      ['STRIPE_ADMISSION_QUEUE_LIMIT', '5workers'],
      ['STRIPE_ADMISSION_QUEUE_LIMIT', '2.5'],
      ['STRIPE_ADMISSION_QUEUE_LIMIT', '-1'],
      ['STRIPE_ADMISSION_QUEUE_LIMIT', '0'],
      ['STRIPE_ADMISSION_TIMEOUT_MS', '5workers'],
      ['STRIPE_ADMISSION_TIMEOUT_MS', '2.5'],
      ['STRIPE_ADMISSION_TIMEOUT_MS', '-1'],
      ['STRIPE_ADMISSION_TIMEOUT_MS', '0'],
    ])('throws an Error naming the variable when %s is set to %p', (envVar, invalidValue) => {
      process.env[envVar] = invalidValue;

      expect(() => new StripePaymentAdapter(stripeService)).toThrow(
        `Invalid configuration for ${envVar}: "${invalidValue}"`,
      );
    });
  });

  describe('authorizeHold', () => {
    it.each([
      ['requires_capture', 'authorized'],
      ['succeeded', 'captured'],
      ['canceled', 'voided'],
      ['processing', 'nonfinal'],
      ['requires_payment_method', 'invalid'],
      ['requires_action', 'nonfinal'],
      ['requires_confirmation', 'nonfinal'],
      ['unknown_status_xyz', 'invalid'],
    ])('normalizes Stripe status %p to %p', async (stripeStatus, expectedStatus) => {
      stripeService.retrievePaymentIntent.mockResolvedValue(
        Object.assign(
          buildMockPaymentIntent({
            id: 'pi_test_1',
            amount: 5000,
            currency: 'usd',
          }),
          { status: stripeStatus },
        ),
      );

      const control = createControl();
      const outcome = await adapter.authorizeHold('pi_test_1', control);

      expect(outcome).toEqual({
        status: expectedStatus,
        intentId: 'pi_test_1',
        amount: 5000,
        currency: 'usd',
        rawStatus: stripeStatus,
      });
      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(stripeService.retrievePaymentIntent).toHaveBeenCalledWith('pi_test_1');
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('propagates error and releases permit when retrievePaymentIntent throws', async () => {
      stripeService.retrievePaymentIntent.mockRejectedValue(new Error('Network error'));

      const control = createControl();
      await expect(adapter.authorizeHold('pi_err', control)).rejects.toThrow('Network error');
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });

  describe('capturePayment', () => {
    it('captures payment intent with captureKey and extracts amount_received', async () => {
      stripeService.capturePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_cap_1',
          status: 'succeeded',
          amount: 5000,
          amount_received: 5000,
          currency: 'usd',
        }),
      );

      const control = createControl();
      const outcome = await adapter.capturePayment('pi_cap_1', 'cap_key_1', control);

      expect(outcome).toEqual({
        success: true,
        intentId: 'pi_cap_1',
        status: 'succeeded',
        capturedAmount: 5000,
        currency: 'usd',
      });
      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(stripeService.capturePaymentIntent).toHaveBeenCalledWith(
        'pi_cap_1',
        undefined,
        'cap_key_1',
      );
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('falls back to amount when amount_received is undefined or null', async () => {
      const fallbackPi = buildMockPaymentIntent({
        id: 'pi_cap_2',
        status: 'succeeded',
        amount: 7500,
        currency: 'eur',
      });
      Reflect.deleteProperty(fallbackPi, 'amount_received');
      stripeService.capturePaymentIntent.mockResolvedValue(fallbackPi);

      const control = createControl();
      const outcome = await adapter.capturePayment('pi_cap_2', 'cap_key_2', control);

      expect(outcome.capturedAmount).toBe(7500);
      expect(outcome.currency).toBe('eur');
      expect(outcome.success).toBe(true);
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('propagates error and releases permit when capturePaymentIntent throws', async () => {
      stripeService.capturePaymentIntent.mockRejectedValue(new Error('Capture failed'));

      const control = createControl();
      await expect(adapter.capturePayment('pi_err', 'cap_key_err', control)).rejects.toThrow(
        'Capture failed',
      );
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it.each([
      ['processing'],
      ['requires_action'],
      ['requires_capture'],
      ['requires_confirmation'],
      ['requires_payment_method'],
      ['canceled'],
    ])(
      'returns success: false when capture returns non-succeeded status %p',
      async (nonSucceededStatus) => {
        stripeService.capturePaymentIntent.mockResolvedValue(
          Object.assign(
            buildMockPaymentIntent({
              id: 'pi_non_succeeded',
              amount: 5000,
              amount_received: 0,
              currency: 'usd',
            }),
            { status: nonSucceededStatus },
          ),
        );

        const control = createControl();
        const outcome = await adapter.capturePayment('pi_non_succeeded', 'cap_key_ns', control);

        expect(outcome).toEqual({
          success: false,
          intentId: 'pi_non_succeeded',
          status: nonSucceededStatus,
          capturedAmount: 0,
          currency: 'usd',
        });
        expect(adapter.semaphore.activeCount).toBe(0);
      },
    );
  });

  describe('voidHold', () => {
    it('calls cancelPaymentIntent and returns VoidHoldOutcome', async () => {
      stripeService.cancelPaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_void_1',
          status: 'canceled',
        }),
      );

      const control = createControl();
      const outcome = await adapter.voidHold('pi_void_1', control);

      expect(outcome).toEqual({
        success: true,
        intentId: 'pi_void_1',
        status: 'canceled',
      });
      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith(
        'pi_void_1',
        'pi_void_1-stripe-void',
      );
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('propagates error and releases permit when cancelPaymentIntent throws', async () => {
      stripeService.cancelPaymentIntent.mockRejectedValue(new Error('Cancel failed'));

      const control = createControl();
      await expect(adapter.voidHold('pi_err', control)).rejects.toThrow('Cancel failed');
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });

  describe('Invocation Control & Order of Operations', () => {
    it('calls control.beforeInvoke() after permit acquisition and immediately before the SDK call in authorizeHold', async () => {
      const callLog: string[] = [];
      let permitAcquiredBeforeInvoke = false;

      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async () => {
          permitAcquiredBeforeInvoke = adapter.semaphore.activeCount === 1;
          callLog.push(`beforeInvoke:activeCount=${adapter.semaphore.activeCount}`);
        }),
      };

      stripeService.retrievePaymentIntent.mockImplementation(
        async (): Promise<Stripe.PaymentIntent> => {
          callLog.push(`retrievePaymentIntent:activeCount=${adapter.semaphore.activeCount}`);
          return buildMockPaymentIntent({
            id: 'pi_ord_1',
            status: 'requires_capture',
          });
        },
      );

      await adapter.authorizeHold('pi_ord_1', control);

      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(permitAcquiredBeforeInvoke).toBe(true);
      expect(callLog).toEqual([
        'beforeInvoke:activeCount=1',
        'retrievePaymentIntent:activeCount=1',
      ]);
      expect(stripeService.retrievePaymentIntent).toHaveBeenCalledTimes(1);
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('calls control.beforeInvoke() after permit acquisition and immediately before the SDK call in capturePayment', async () => {
      const callLog: string[] = [];
      let permitAcquiredBeforeInvoke = false;

      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async () => {
          permitAcquiredBeforeInvoke = adapter.semaphore.activeCount === 1;
          callLog.push(`beforeInvoke:activeCount=${adapter.semaphore.activeCount}`);
        }),
      };

      stripeService.capturePaymentIntent.mockImplementation(
        async (): Promise<Stripe.PaymentIntent> => {
          callLog.push(`capturePaymentIntent:activeCount=${adapter.semaphore.activeCount}`);
          return buildMockPaymentIntent({
            id: 'pi_ord_2',
            status: 'succeeded',
          });
        },
      );

      await adapter.capturePayment('pi_ord_2', 'cap_key_ord', control);

      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(permitAcquiredBeforeInvoke).toBe(true);
      expect(callLog).toEqual(['beforeInvoke:activeCount=1', 'capturePaymentIntent:activeCount=1']);
      expect(stripeService.capturePaymentIntent).toHaveBeenCalledTimes(1);
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('calls control.beforeInvoke() after permit acquisition and immediately before the SDK call in voidHold', async () => {
      const callLog: string[] = [];
      let permitAcquiredBeforeInvoke = false;

      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockImplementation(async () => {
          permitAcquiredBeforeInvoke = adapter.semaphore.activeCount === 1;
          callLog.push(`beforeInvoke:activeCount=${adapter.semaphore.activeCount}`);
        }),
      };

      stripeService.cancelPaymentIntent.mockImplementation(
        async (): Promise<Stripe.PaymentIntent> => {
          callLog.push(`cancelPaymentIntent:activeCount=${adapter.semaphore.activeCount}`);
          return buildMockPaymentIntent({
            id: 'pi_ord_3',
            status: 'canceled',
          });
        },
      );

      await adapter.voidHold('pi_ord_3', control);

      expect(control.beforeInvoke).toHaveBeenCalledTimes(1);
      expect(permitAcquiredBeforeInvoke).toBe(true);
      expect(callLog).toEqual(['beforeInvoke:activeCount=1', 'cancelPaymentIntent:activeCount=1']);
      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and NEVER calls StripeService when control.beforeInvoke() throws in authorizeHold', async () => {
      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockRejectedValue(new Error('Fencing token check failed')),
      };

      await expect(adapter.authorizeHold('pi_fence_1', control)).rejects.toThrow(
        'Fencing token check failed',
      );

      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and NEVER calls StripeService when control.beforeInvoke() throws in capturePayment', async () => {
      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockRejectedValue(new Error('Fencing token check failed')),
      };

      await expect(adapter.capturePayment('pi_fence_2', 'cap_fence', control)).rejects.toThrow(
        'Fencing token check failed',
      );

      expect(stripeService.capturePaymentIntent).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });

    it('releases permit and NEVER calls StripeService when control.beforeInvoke() throws in voidHold', async () => {
      const control: PortInvocationControl = {
        beforeInvoke: jest.fn().mockRejectedValue(new Error('Fencing token check failed')),
      };

      await expect(adapter.voidHold('pi_fence_3', control)).rejects.toThrow(
        'Fencing token check failed',
      );

      expect(stripeService.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(adapter.semaphore.activeCount).toBe(0);
    });
  });

  describe('Admission Control: Queue Full & Timeout Guarantees', () => {
    it('rejects with AdmissionQueueFullException without calling beforeInvoke or StripeService when queue is full', async () => {
      // 1 active, 1 queue limit
      const sem = new BoundedSemaphore(1, 1, 5000);
      const customAdapter = new StripePaymentAdapter(stripeService, sem);

      // Acquire active permit
      const releasePermit1 = await sem.acquire();
      expect(sem.activeCount).toBe(1);

      // Fill the single waiting slot in queue
      const queuedCallPromise = customAdapter.authorizeHold('pi_queued', createControl());
      expect(sem.waitingCount).toBe(1);

      // Next call exceeds queueLimit (1)
      const controlBlocked = createControl();
      await expect(customAdapter.authorizeHold('pi_overflow', controlBlocked)).rejects.toThrow(
        AdmissionQueueFullException,
      );

      expect(controlBlocked.beforeInvoke).not.toHaveBeenCalled();
      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();

      // Clean up queued call
      stripeService.retrievePaymentIntent.mockResolvedValue(
        buildMockPaymentIntent({
          id: 'pi_queued',
          status: 'requires_capture',
          amount: 1000,
          currency: 'usd',
        }),
      );

      releasePermit1();
      await queuedCallPromise;
      expect(sem.activeCount).toBe(0);
      expect(sem.waitingCount).toBe(0);
    });

    it('rejects with AdmissionTimeoutException without calling beforeInvoke or StripeService when admission times out', async () => {
      jest.useFakeTimers();
      // 1 active, 2 queue limit, 1000ms timeout
      const sem = new BoundedSemaphore(1, 2, 1000);
      const customAdapter = new StripePaymentAdapter(stripeService, sem);

      // Saturate active slot
      const releasePermit1 = await sem.acquire();

      const control = createControl();
      let capturedError: unknown;
      const callPromise = customAdapter
        .authorizeHold('pi_timeout', control)
        .catch((error: unknown): void => {
          capturedError = error;
        });
      expect(sem.waitingCount).toBe(1);
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await callPromise;
      expect(capturedError).toBeInstanceOf(AdmissionTimeoutException);

      expect(control.beforeInvoke).not.toHaveBeenCalled();
      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
      expect(sem.waitingCount).toBe(0);
      expect(sem.activeCount).toBe(1);

      releasePermit1();
      expect(sem.activeCount).toBe(0);
    });
  });

  describe('Module Wiring (StripeModule)', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_mock_module_key';
    });

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('binds and exports PAYMENT_GATEWAY_PORT to StripePaymentAdapter in StripeModule', async () => {
      const moduleRef: TestingModule = await Test.createTestingModule({
        imports: [StripeModule],
      }).compile();

      const gatewayPort = moduleRef.get<PaymentGatewayPort>(PAYMENT_GATEWAY_PORT);
      const adapterInstance = moduleRef.get<StripePaymentAdapter>(StripePaymentAdapter);
      const stripeServiceInstance = moduleRef.get<StripeService>(StripeService);

      expect(gatewayPort).toBeDefined();
      expect(adapterInstance).toBeDefined();
      expect(stripeServiceInstance).toBeDefined();

      expect(gatewayPort).toBeInstanceOf(StripePaymentAdapter);
      expect(adapterInstance).toBeInstanceOf(StripePaymentAdapter);
      expect(moduleRef.get(PAYMENT_GATEWAY_PORT)).toBe(moduleRef.get(StripePaymentAdapter));
    });
  });
});
