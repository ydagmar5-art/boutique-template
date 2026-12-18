import "server-only";
import { brand } from "@/config/brand.config";
import { read, write } from "@/lib/db/store";
import { createOrderOnce } from "@/lib/payments/finalize";
import { createOrder } from "@/lib/actions/orders";
import type { CheckoutDraft } from "@/lib/actions/checkout";
import type { Order } from "@/lib/db/seed";

/*
  ╔══════════════════════════════════════════════════════════════════╗
  ║  PAYBYRD — carte sur place (Card Collect) + carte enregistrée     ║
  ╚══════════════════════════════════════════════════════════════════╝

  1. Le navigateur affiche les champs carte de Paybyrd (iframes servies
     par pci-components.paybyrd.com) et ne reçoit qu'un jeton éphémère.
  2. `payPaybyrd` (lib/actions/checkout.ts) recalcule le panier, met le
     brouillon à l'abri (`pending_paybyrd_<ref>`), puis débite le jeton
     avec `acceptTokenization` : la carte est ENREGISTRÉE chez Paybyrd
     (tokenId) pour la refacturation (/admin/refacturation).
  3. 3-D Secure : Paybyrd renvoie une URL ; la cliente y valide, puis
     revient sur /checkout/paybyrd-retour?ref=… qui relit la transaction.
  4. Filet : le webhook /api/webhooks/paybyrd crée la commande si la
     cliente ne revient jamais (onglet fermé pendant le 3-D Secure).

  ⚠️ Une seule adresse d'API pour le test ET la production :
  gateway.paybyrd.com. C'est la CLÉ qui choisit le mode (une clé de test
  y répond `useSimulated: true`). L'adresse « gatewaysandbox » de leur
  documentation refuse les clés de test (401) — constaté le 17/12/2026.
*/

export const PAYBYRD_API = "https://gateway.paybyrd.com";
export const PAYBYRD_WEBHOOK_API = "https://webhook.paybyrd.com";

/** Clés selon le mode : test et production rangées SÉPARÉMENT. */
export function clesPaybyrd(mode: string | undefined, c: Record<string, string | undefined> = {}) {
  const live = mode === "live";
  return {
    live,
    apiKey: (live ? c.apiKey : c.sandboxApiKey) ?? "",
    webhookKeyField: live ? "webhookKey" : "sandboxWebhookKey",
    webhookIdField: live ? "webhookId" : "sandboxWebhookId",
  };
}

export async function appelPaybyrd<T = Record<string, unknown>>(
  apiKey: string,
  chemin: string,
  init: { method?: string; body?: unknown; base?: string; idempotence?: string } = {},
): Promise<{ status: number; data: T }> {
  const r = await fetch(`${init.base ?? PAYBYRD_API}${chemin}`, {
    method: init.method ?? "GET",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.idempotence ? { "idempotency-key": init.idempotence } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as T };
}

export interface TransactionPaybyrd {
  transactionId?: string;
  orderRef?: string;
  status?: string;
  code?: string;
  description?: string;
  isoAmount?: number;
  brand?: string;
  maskedCardNumber?: string;
  card?: { holder?: string; expiresAt?: string; maskedNumber?: string };
  action?: { type?: string; url?: string };
  tokenization?: { tokenId?: string; status?: string };
  acquirerResponseMessage?: string;
}

export async function lireTransaction(apiKey: string, id: string): Promise<TransactionPaybyrd | null> {
  const r = await appelPaybyrd<{ data?: TransactionPaybyrd } & TransactionPaybyrd>(
    apiKey,
    `/api/v2/transactions/${encodeURIComponent(id)}`,
  );
  if (r.status !== 200) return null;
  return r.data.data ?? r.data;
}

export const reussie = (t?: TransactionPaybyrd | null) =>
  !!t && String(t.status).toLowerCase() === "success";

/** Codes Paybyrd → message clair, sans accuser la carte à tort. */
export function messagePaybyrd(t?: TransactionPaybyrd | null): string {
  const m = `${t?.code ?? ""} ${t?.description ?? ""} ${t?.acquirerResponseMessage ?? ""}`.toLowerCase();
  if (/insufficient|fonds/.test(m)) return "Paiement refusé : provision insuffisante.";
  if (/expired|expir/.test(m)) return "La carte est expirée ou la date est incorrecte.";
  if (/cvv|cvc|security code/.test(m)) return "Le code de sécurité (CVV) est incorrect.";
  if (/3ds|authenticat|challenge/.test(m))
    return "La validation de votre banque (3-D Secure) n'a pas abouti. Réessayez et validez la demande de votre banque.";
  if (/declin|refus|not authori|unauthori|do not honou?r/.test(m))
    return "Paiement refusé par votre banque. Essayez une autre carte ou contactez votre banque.";
  return "Le paiement n'a pas abouti. Vérifiez votre carte ou réessayez dans un instant.";
}

/* ─────────────── Brouillon et cartes enregistrées ─────────────── */

export interface BrouillonPaybyrd {
  at: string;
  draft: CheckoutDraft;
  live: boolean;
  transactionId?: string;
  done?: boolean;
  orderId?: string;
}
export const cleBrouillon = (ref: string) => `pending_paybyrd_${ref}`;

/** Carte enregistrée chez Paybyrd, par e-mail (la plus récente gagne). */
export interface CartePaybyrd {
  email: string;
  nom: string;
  tokenId: string;
  carte: string;
  live: boolean;
  dernierAchat: string;
  depenseCents: number;
}
export const CLE_CARTES = "paybyrd_cartes";

async function memoriserCarte(b: BrouillonPaybyrd, t: TransactionPaybyrd) {
  const tokenId = t.tokenization?.tokenId;
  const actif = String(t.tokenization?.status ?? "").toLowerCase() === "active";
  const email = b.draft.email.trim().toLowerCase();
  if (!tokenId || !actif || !email) return;
  const cartes = await read<CartePaybyrd[]>(CLE_CARTES, []);
  const avant = cartes.find((c) => c.email === email && c.live === b.live);
  const masque = t.maskedCardNumber ?? t.card?.maskedNumber ?? "";
  const carte = `${t.brand ?? "Carte"}${masque ? ` •••• ${masque.slice(-4)}` : ""}`;
  const fiche: CartePaybyrd = {
    email,
    nom: b.draft.customer,
    tokenId,
    carte,
    live: b.live,
    dernierAchat: new Date().toISOString(),
    depenseCents: (avant?.depenseCents ?? 0) + b.draft.total,
  };
  await write(CLE_CARTES, [fiche, ...cartes.filter((c) => c !== avant)].slice(0, 5000));
}

/**
 * Transforme une transaction RÉUSSIE en commande, une seule fois, que l'appel
 * vienne de la page de retour, de l'action de paiement ou du webhook.
 */
export async function commandePaybyrd(
  ref: string,
  t: TransactionPaybyrd,
): Promise<{ orderId?: string; pending?: true; error?: string }> {
  const b = await read<BrouillonPaybyrd | null>(cleBrouillon(ref), null);
  if (!b?.draft) return { error: "Brouillon introuvable." };
  if (b.done && b.orderId) return { orderId: b.orderId };
  const tid = String(t.transactionId ?? b.transactionId ?? "");
  if (!tid || !reussie(t)) return { error: messagePaybyrd(t) };
  if (typeof t.isoAmount === "number" && Math.abs(t.isoAmount - b.draft.total) > 1) {
    console.error("[paybyrd] montant différent du brouillon :", tid, t.isoAmount, b.draft.total);
  }
  const draft = b.draft;
  const res = await createOrderOnce(`paybyrd_${tid}`, cleBrouillon(ref), async () => {
    const deja = (await read<Order[]>("orders", [])).find((o) => o.pspRef === tid);
    if (deja) return deja.id;
    const { id } = await createOrder({
      customer: draft.customer,
      email: draft.email,
      address: draft.address,
      items: draft.items,
      total: draft.total,
      subtotal: draft.subtotal,
      discounts: draft.discounts,
      psp: b.live ? "Paybyrd" : "Paybyrd (test)",
      phone: draft.phone,
      pspRef: tid,
      source: draft.source,
      mesure: b.live ? draft.mesure : { refus: true },
    });
    return id;
  });
  if (res.orderId) {
    await write(cleBrouillon(ref), { ...b, transactionId: tid, done: true, orderId: res.orderId });
    await memoriserCarte(b, t).catch((e) => console.error("[paybyrd] carte non mémorisée :", e));
  }
  return res;
}

/* ─────────────── Préparation automatique (admin) ─────────────── */

/**
 * Lancée à l'enregistrement dans /admin/payments : vérifie la clé, puis
 * crée (ou retrouve) le webhook du filet de sécurité. Paybyrd génère la
 * clé qu'il enverra dans l'en-tête `x-api-key` : on la garde pour
 * authentifier ses appels.
 */
export async function preparerPaybyrd(
  mode: "test" | "live",
  cred: Record<string, string>,
): Promise<{ error?: string; extra?: Record<string, string> }> {
  const k = clesPaybyrd(mode, cred);
  const verif = await appelPaybyrd(k.apiKey, "/api/v2/tokens?customReference=verification-cle");
  if (verif.status === 401 || verif.status === 403) {
    return { error: `Clé API refusée par Paybyrd. Vérifie qu'il s'agit bien de la clé ${mode === "live" ? "de PRODUCTION" : "de TEST"}.` };
  }
  if (verif.status >= 500 || verif.status === 0) return { error: "Paybyrd ne répond pas. Réessaie dans un instant." };

  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");
  if (!site.startsWith("https://")) return { extra: {} };
  const url = `${site}/api/webhooks/paybyrd`;
  type Reglage = { id?: string; url?: string; credential?: { type?: string; apiKey?: string } };
  const liste = await appelPaybyrd<{ data?: Reglage[] }>(k.apiKey, "/api/v1/settings", { base: PAYBYRD_WEBHOOK_API });
  let reglage = (liste.data.data ?? []).find((s) => s.url === url && s.credential?.apiKey);
  if (!reglage) {
    const cree = await appelPaybyrd<{ data?: Reglage }>(k.apiKey, "/api/v1/settings", {
      base: PAYBYRD_WEBHOOK_API,
      method: "POST",
      body: {
        url,
        credentialType: "api-key",
        events: ["transaction.payment.success", "order.paid"],
        paymentMethods: ["card"],
      },
    });
    reglage = cree.data.data;
  }
  if (!reglage?.id || !reglage.credential?.apiKey) {
    console.error("[paybyrd] webhook non créé :", JSON.stringify(liste.data).slice(0, 300));
    return { error: "Clé valide, mais le webhook de rattrapage n'a pas pu être créé. Réessaie." };
  }
  return { extra: { [k.webhookIdField]: reglage.id, [k.webhookKeyField]: reglage.credential.apiKey } };
}

/** Devise et libellé communs aux débits. */
export const DEVISE = brand.currency;
