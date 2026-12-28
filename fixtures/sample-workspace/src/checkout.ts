export interface PaymentResult {
  transactionId: string;
  chargedCents: number;
}

export async function chargeCard(
  endpointUrl: string,
  orderId: string,
  amountCents: number
): Promise<PaymentResult> {
  // Missing request timeout, idempotency key, and bounded retry logic.
  const response = await fetch(`${endpointUrl}/v1/charges`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId, amountCents })
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from payment gateway for ${orderId}`);
  }

  return (await response.json()) as PaymentResult;
}
