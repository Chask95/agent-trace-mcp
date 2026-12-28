import { chargeCard } from "./checkout.js";

export async function handleCheckout(orderId: string, amountCents: number): Promise<number> {
  const gatewayUrl = process.env.PAYMENT_GATEWAY_URL ?? "https://payments.example.local";
  await chargeCard(gatewayUrl, orderId, amountCents);
  return 200;
}
