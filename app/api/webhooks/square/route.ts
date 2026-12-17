import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getGatewayConfig } from "@/lib/payments/gateway-store";
import { read, write } from "@/lib/db/store";
import { createOrderOnce } from "@/lib/payments/finalize";
import { createOrder } from "@/lib/actions/orders";
import type { CheckoutDraft } from "@/lib/actions/checkout";
import type { Order } from "@/lib/db/seed";

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  WEBHOOK SQUARE — filet de sécurité                              ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Si la page de la cliente se coupe entre le débit et la création de la
 * commande (onglet fermé, réseau perdu, 3-D Secure sur un autre appareil),
 * Square prévient ici. On retrouve le brouillon mis à l'abri AVANT le débit
 * par `paySquare` grâce à `reference_id`, et on crée la commande.
 *
 * Signature : HMAC-SHA256 (base64) de « URL de notification + corps brut »,
 * avec la clé de signature de l'abonnement, en-tête
 * `x-square-hmacsha256-signature`. Clé : `gateways.square.credentials
 * .webhookSignatureKey`, posée par la création de l'abonnement.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ORDERS = "orders";

export async function POST(req: Request) {
  const corps = await req.text();
  const cfg = await getGatewayConfig("square");
  const c = cfg?.credentials ?? {};
  /* Production ET sandbox : chacune a son abonnement et sa clé. */
  const paires = (
    [
      [c.webhookSignatureKey, c.webhookUrl, false],
      [c.sandboxWebhookSignatureKey, c.sandboxWebhookUrl, true],
    ] as [string | undefined, string | undefined, boolean][]
  ).filter((p): p is [string, string, boolean] => Boolean(p[0] && p[1]));
  if (!paires.length) {
    return NextResponse.json({ error: "non configuré" }, { status: 503 });
  }

  const sr = Buffer.from(req.headers.get("x-square-hmacsha256-signature") ?? "");
  const signe = paires.find(([cle, url]) => {
    const sa = Buffer.from(createHmac("sha256", cle).update(url + corps).digest("base64"));
    return sa.length === sr.length && timingSafeEqual(sa, sr);
  });
  const sandbox = signe?.[2] === true;
  if (!signe) {
    return NextResponse.json({ error: "signature" }, { status: 401 });
  }

  let evt: {
    type?: string;
    data?: { object?: { payment?: { id?: string; status?: string; reference_id?: string; amount_money?: { amount?: number } } } };
  };
  try {
    evt = JSON.parse(corps);
  } catch {
    return NextResponse.json({ error: "json" }, { status: 400 });
  }
  const p = evt.data?.object?.payment;
  if (!p?.id || p.status !== "COMPLETED" || !p.reference_id) {
    return NextResponse.json({ ok: true, ignore: true });
  }
  const pid = p.id;
  const connue = (o: Order[]) => o.some((c) => c.pspRef === pid);

  // La page finit en général d'elle-même : on la laisse passer d'abord.
  await new Promise((r) => setTimeout(r, 4000));
  if (connue(await read<Order[]>(ORDERS, []))) return NextResponse.json({ ok: true, deja: true });

  const cleBrouillon = `pending_square_${p.reference_id}`;
  const b = await read<{ done?: boolean; orderId?: string; draft?: CheckoutDraft } | null>(cleBrouillon, null);
  if (b?.done) return NextResponse.json({ ok: true, deja: true });
  const draft = b?.draft;
  if (!draft) {
    console.warn("[webhook square] paiement sans brouillon :", pid, p.amount_money?.amount);
    return NextResponse.json({ ok: true, orpheline: true });
  }
  if (typeof p.amount_money?.amount === "number" && Math.abs(p.amount_money.amount - draft.total) > 1) {
    console.error("[webhook square] montant différent du brouillon :", pid, p.amount_money.amount, draft.total);
  }

  try {
    const { orderId } = await createOrderOnce(`square_${pid}`, `square_done_${pid}`, async () => {
      if (connue(await read<Order[]>(ORDERS, []))) return "deja";
      const { id } = await createOrder({
        customer: draft.customer,
        email: draft.email,
        address: draft.address,
        items: draft.items,
        total: draft.total,
        subtotal: draft.subtotal,
        discounts: draft.discounts,
        psp: sandbox ? "Square (sandbox)" : "Square",
        phone: draft.phone,
        pspRef: pid,
        source: draft.source,
        mesure: sandbox ? { refus: true } : draft.mesure,
      });
      return id;
    });
    if (orderId && orderId !== "deja") {
      await write(`square_done_${pid}`, { done: true, orderId });
      await write(cleBrouillon, { ...b, done: true, orderId, paymentId: pid });
      console.info("[webhook square] commande créée par le filet de sécurité :", orderId, pid);
      return NextResponse.json({ ok: true, commande: orderId });
    }
    return NextResponse.json({ ok: true, deja: true });
  } catch (e) {
    console.error("[webhook square] création impossible :", pid, e);
    return NextResponse.json({ error: "création impossible" }, { status: 500 });
  }
}
