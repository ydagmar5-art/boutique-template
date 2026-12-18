import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getGatewayConfig } from "@/lib/payments/gateway-store";
import { read } from "@/lib/db/store";
import {
  cleBrouillonCommas,
  commandeCommas,
  controleCommas,
  type BrouillonCommas,
} from "@/lib/payments/commas";

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  WEBHOOK COMMAS — filet de sécurité                              ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Si le navigateur ne confirme pas (onglet fermé, réseau perdu, transaction
 * pas encore lisible), Commas prévient ici par `payment.succeeded`.
 *
 * Authentification : HMAC-SHA256 du corps BRUT avec le secret reçu à la
 * création de l'abonnement (`webhookSecret` / `sandboxWebhookSecret`),
 * en-tête `x-webhook-signature` (hexadécimal).
 *
 * La référence de notre brouillon voyage dans les métadonnées du paiement
 * (`api_metadata.data.ref`) ; produit, montant et date sont recontrôlés.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function signatureValide(corps: string, recue: string, secret?: string) {
  if (!secret || !/^[0-9a-f]+$/i.test(recue)) return false;
  const attendue = Buffer.from(createHmac("sha256", secret).update(corps).digest("hex"), "hex");
  const fournie = Buffer.from(recue, "hex");
  return fournie.length === attendue.length && timingSafeEqual(fournie, attendue);
}

/** Cherche notre référence (32 caractères hexadécimaux) dans les métadonnées. */
function refDans(o: unknown, prof = 0): string | null {
  if (!o || typeof o !== "object" || prof > 4) return null;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (k === "ref" && typeof v === "string" && /^[a-f0-9]{32}$/.test(v)) return v;
    const r = typeof v === "object" ? refDans(v, prof + 1) : null;
    if (r) return r;
  }
  return null;
}

type Evenement = {
  id?: string;
  type?: string;
  data?: {
    payment_id?: string;
    amount?: number;
    created_at?: string;
    item?: { id?: string };
    productID?: string;
    api_metadata?: unknown;
    metadata?: unknown;
  };
};

export async function POST(req: Request) {
  const corps = await req.text();
  const c = (await getGatewayConfig("commas"))?.credentials ?? {};
  if (!c.webhookSecret && !c.sandboxWebhookSecret) return NextResponse.json({ error: "non configuré" }, { status: 503 });
  const sig = req.headers.get("x-webhook-signature") ?? "";
  const live = signatureValide(corps, sig, c.webhookSecret);
  if (!live && !signatureValide(corps, sig, c.sandboxWebhookSecret)) {
    return NextResponse.json({ error: "signature" }, { status: 401 });
  }

  let evt: Evenement;
  try {
    evt = JSON.parse(corps);
  } catch {
    return NextResponse.json({ error: "json" }, { status: 400 });
  }
  if (evt.type !== "payment.succeeded" || !evt.data) return NextResponse.json({ ok: true, ignore: true });

  const ref = refDans(evt.data.api_metadata) ?? refDans(evt.data.metadata);
  if (!ref) {
    console.info("[webhook commas] paiement sans référence boutique :", evt.data.payment_id);
    return NextResponse.json({ ok: true, ignore: true });
  }
  // Le navigateur finit en général de lui-même : on le laisse passer d'abord.
  await new Promise((r) => setTimeout(r, 4000));
  const b = await read<BrouillonCommas | null>(cleBrouillonCommas(ref), null);
  if (!b?.draft) {
    console.warn("[webhook commas] paiement sans brouillon :", evt.data.payment_id, evt.data.amount);
    return NextResponse.json({ ok: true });
  }
  if (b.done) return NextResponse.json({ ok: true, deja: true });
  if (b.live !== live) return NextResponse.json({ ok: true, ignore: "mode" });
  const probleme = controleCommas(b, {
    produitId: evt.data.item?.id ?? evt.data.productID,
    montant: evt.data.amount,
    date: evt.data.created_at,
  });
  if (probleme) {
    console.error("[webhook commas] paiement refusé :", evt.data.payment_id, probleme);
    return NextResponse.json({ ok: true, refuse: probleme });
  }
  try {
    const r = await commandeCommas(ref, String(evt.data.payment_id ?? evt.id ?? ref));
    if (r.orderId) console.info("[webhook commas] commande assurée par le filet :", r.orderId);
    return NextResponse.json({ ok: true, commande: r.orderId ?? null });
  } catch (e) {
    if (String(e).includes("déjà utilisé")) return NextResponse.json({ ok: true, deja: true });
    console.error("[webhook commas] création impossible :", e);
    return NextResponse.json({ error: "création impossible" }, { status: 500 });
  }
}
