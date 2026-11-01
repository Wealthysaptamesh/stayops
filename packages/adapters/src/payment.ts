import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export interface PaymentOrderInput {
  amountMinor: number;
  currency: string;
  merchantRef: string;
  receipt: string;
}

/** The fields a capture must match before any money is recorded. */
export interface PaymentEvent {
  type: 'payment.captured' | 'payment.failed';
  providerPaymentId: string;
  providerOrderId: string;
  merchantRef: string;
  amountMinor: number;
  currency: string;
}

export interface PaymentGatewayAdapter {
  readonly provider: string;
  readonly simulated: boolean;
  createOrder(input: PaymentOrderInput): Promise<{ providerOrderId: string }>;
  verify(rawBody: string, signature: string): boolean;
}

/** Local stand-in for a hosted gateway. It moves no money and is never a live collection path. */
export class SimulatedPaymentGateway implements PaymentGatewayAdapter {
  readonly provider = 'simulator';
  readonly simulated = true;

  constructor(private readonly secret: string) {}

  async createOrder(input: PaymentOrderInput): Promise<{ providerOrderId: string }> {
    return { providerOrderId: `order_sim_${input.receipt}_${randomUUID().slice(0, 8)}` };
  }

  sign(rawBody: string): string {
    return createHmac('sha256', this.secret).update(rawBody).digest('hex');
  }

  verify(rawBody: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(rawBody));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
