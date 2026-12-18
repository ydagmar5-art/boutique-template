import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getGatewayConfig } from "@/lib/payments/gateway-store";
import { read } from "@/lib/db/store";
import {
  cleBrouillon,
  clesPaybyrd,
  commandePaybyrd,
  lireTransaction,
  reussie,
  type BrouillonPaybyrd,
} from "@/lib/payments/paybyrd";

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  WEBHOOK PAYBYRD — filet de sécurité                             ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Si la cliente ne revient pas du 3-D Secure (onglet fermé, réseau perdu),
 * Paybyrd prévient ici. On ne croit JAMAIS le contenu de l'appel : on en tire
 * l'identifiant de transaction, on la relit chez Paybyrd avec notre clé, et
 * on crée la commande depuis le brouillon `pending_paybyrd_<orderRef>`.
 *
 * Authentification : Paybyrd envoie la clé générée à la création du webhook
 * (en-tête `x-api-key`), gardée dans `webhookKey` / `sandboxWebhookKey`.
 * Tout code autre que 2xx est renvoyé par Paybyrd (jusqu'à 50 fois).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const egal = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Identifiants de transaction de l'appel. Format constaté le 17/12/2026 :
 * `{ id, settingsId, event: "transaction.payment.success",
 *    paymentMethod: "card", referenceIds: ["<transactionId>"] }`.
 * On accepte aussi `transactionId` / `paymentId`, au cas où il évoluerait.
 */
function idsTransaction(o: unknown, out = new Set<string>(), prof = 0): Set<string> {
  if (!o || typeof o !== "object" || prof > 4) return out;
  const guid = (v: unknown) => typeof v === "string" && /^[0-9a-f-]{32,36}$/i.test(v);
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (/^referenceIds$/i.test(k) && Array.isArray(v)) v.filter(guid).forEach((x) => out.add(x as string));
    else if (/^(transactionId|paymentId)$/i.test(k) && guid(v)) out.add(v as string);
    else if (typeof v === "object") idsTransaction(v, out, prof + 1);
  }
  return out;
}

export async function POST(req: Request) {
  const corps = await req.text();
  const cfg = await getGatewayConfig("paybyrd");
  const c = cfg?.credentials ?? {};
  const recue = req.headers.get("x-api-key") ?? "";
  const mode = c.webhookKey && egal(recue, c.webhookKey)
    ? "live"
    : c.sandboxWebhookKey && egal(recue, c.sandboxWebhookKey)
      ? "test"
      : null;
  if (!c.webhookKey && !c.sandboxWebhookKey) return NextResponse.json({ error: "non configuré" }, { status: 503 });
  if (!mode) return NextResponse.json({ error: "clé" }, { status: 401 });

  let evt: unknown;
  try {
    evt = JSON.parse(corps);
  } catch {
    return NextResponse.json({ error: "json" }, { status: 400 });
  }
  const ids = [...idsTransaction(evt)];
  if (!ids.length) {
    console.info("[webhook paybyrd] appel sans transaction :", corps.slice(0, 300));
    return NextResponse.json({ ok: true, ignore: true });
  }

  const { apiKey } = clesPaybyrd(mode, c);
  // La page de retour finit en général d'elle-même : on la laisse passer d'abord.
  await new Promise((r) => setTimeout(r, 4000));
  for (const id of ids) {
    const t = await lireTransaction(apiKey, id);
    if (!t || !reussie(t) || !t.orderRef) continue;
    const ref = t.orderRef;
    const b = await read<BrouillonPaybyrd | null>(cleBrouillon(ref), null);
    if (!b?.draft) {
      console.warn("[webhook paybyrd] paiement sans brouillon :", id, t.isoAmount);
      continue;
    }
    if (b.done) return NextResponse.json({ ok: true, deja: true });
    try {
      const r = await commandePaybyrd(ref, t);
      if (r.orderId) {
        console.info("[webhook paybyrd] commande assurée par le filet :", r.orderId, id);
        return NextResponse.json({ ok: true, commande: r.orderId });
      }
    } catch (e) {
      console.error("[webhook paybyrd] création impossible :", id, e);
      return NextResponse.json({ error: "création impossible" }, { status: 500 });
    }
  }
  return NextResponse.json({ ok: true });
}
