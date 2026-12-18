import "server-only";
import { createHash } from "node:crypto";
import { brand } from "@/config/brand.config";
import { acquireLock, read, releaseLock, write } from "@/lib/db/store";
import { createOrderOnce } from "@/lib/payments/finalize";
import { createOrder } from "@/lib/actions/orders";
import type { CheckoutDraft } from "@/lib/actions/checkout";
import type { Order } from "@/lib/db/seed";

/*
  ╔══════════════════════════════════════════════════════════════════╗
  ║  COMMAS (ex-FanBasis) — paiement intégré + carte réutilisable     ║
  ╚══════════════════════════════════════════════════════════════════╝

  Commas n'accepte pas de montant libre : le formulaire intégré (iframe
  embedded.fanbasis.io) débite toujours le prix d'un PRODUIT Commas.
  D'où une « grille de prix » plutôt qu'un produit par commande :

  1. `produitCommas(total)` : UN produit Commas par montant (« <Boutique> —
     commande 39,90 € »), créé au premier panier à ce prix puis réutilisé
     pour toujours (kv `commas_produits`, rangé par clé API).
  2. Le navigateur affiche l'iframe de ce produit, sans habillage (produit,
     e-mail, nom, adresse masqués et pré-remplis depuis notre formulaire),
     et c'est NOTRE bouton « Payer » qui la soumet (`submitForm`).
  3. Le brouillon est mis à l'abri AVANT le paiement (`pending_commas_<ref>`),
     la référence voyage dans les métadonnées du paiement.
  4. `checkout:success` → `confirmerCommas` relit la transaction chez Commas
     (produit, montant, date) et crée la commande. Filet : le webhook signé
     `payment.succeeded` fait la même chose si le navigateur ne revient pas.

  Commas est « vendeur officiel » (merchant of record) : le relevé de la
  cliente porte COMMAS.COM / FANBASIS. Les montants sont dans la devise du
  compte vendeur.
*/

export const COMMAS_API = { live: "https://www.fanbasis.com", test: "https://api-sandbox.commas.net" };

export function clesCommas(mode: string | undefined, c: Record<string, string | undefined> = {}) {
  const live = mode === "live";
  const apiKey = (live ? c.apiKey : c.sandboxApiKey) ?? "";
  return {
    live,
    apiKey,
    base: live ? COMMAS_API.live : COMMAS_API.test,
    environment: (live ? "production" : "sandbox") as "production" | "sandbox",
    webhookSecretField: live ? "webhookSecret" : "sandboxWebhookSecret",
    webhookIdField: live ? "webhookId" : "sandboxWebhookId",
    /** Empreinte de la clé : produits et session sont rangés par clé. */
    empreinte: apiKey ? createHash("sha256").update(apiKey).digest("hex").slice(0, 16) : "",
  };
}
export type ClesCommas = ReturnType<typeof clesCommas>;

export async function appelCommas<T = Record<string, unknown>>(
  k: Pick<ClesCommas, "apiKey" | "base">,
  chemin: string,
  init: { method?: string; body?: unknown; idempotence?: string } = {},
): Promise<{ status: number; data: T; brut: Record<string, unknown> }> {
  const r = await fetch(`${k.base}${chemin}`, {
    method: init.method ?? "GET",
    headers: {
      "x-api-key": k.apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.idempotence ? { "Idempotency-Key": init.idempotence } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  const brut = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: r.status, data: (brut.data ?? {}) as T, brut };
}

/* ─────────────── Grille de prix : un produit par montant ─────────────── */

const CLE_PRODUITS = "commas_produits";
type Grille = Record<string, { id: string; handle: string }>; // `${empreinte}_${centimes}`

const euros = (c: number) =>
  (c / 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const handleDe = (lien?: unknown) =>
  typeof lien === "string" ? (lien.match(/agency-checkout\/([^/?#]+)\//)?.[1] ?? "") : "";

type ProduitListe = { id?: string; title?: string; price?: string; payment_link?: string };

/** Produits du compte (100 premiers) : sert à retrouver l'identifiant boutique et les prix existants. */
async function listerProduits(k: ClesCommas): Promise<ProduitListe[]> {
  const r = await appelCommas<{ data?: ProduitListe[] }>(k, "/public-api/products?per_page=100");
  return Array.isArray(r.data.data) ? r.data.data : [];
}

/*
  Identifiant boutique (« creator handle ») exigé par le formulaire intégré.
  ⚠️ Constaté le 18/12/2026 : la création d'un produit ne le renvoie plus
  (`payment_link` au format /checkout/<code>), seule la LISTE des produits
  donne encore `…/agency-checkout/<handle>/<id>`.
*/
async function handleCommas(k: ClesCommas, liste?: ProduitListe[]): Promise<string> {
  const cle = `commas_handle_${k.empreinte}`;
  const connu = await read<string>(cle, "");
  if (connu) return connu;
  const h = (liste ?? (await listerProduits(k))).map((x) => handleDe(x.payment_link)).find(Boolean) ?? "";
  if (h) await write(cle, h);
  return h;
}

/** Produit Commas au prix exact du panier : créé une fois, réutilisé ensuite. */
export async function produitCommas(k: ClesCommas, centimes: number): Promise<{ id: string; handle: string }> {
  if (!Number.isInteger(centimes) || centimes < 100) throw new Error("Montant minimum Commas : 1,00 €.");
  const cle = `${k.empreinte}_${centimes}`;
  const connu = (await read<Grille>(CLE_PRODUITS, {}))[cle];
  if (connu) return connu;

  // Deux paniers au même nouveau prix en même temps : un seul crée le produit.
  if (!(await acquireLock(`commas_produit_${cle}`))) {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const p = (await read<Grille>(CLE_PRODUITS, {}))[cle];
      if (p) return p;
    }
    throw new Error("Création du produit Commas en cours, réessaie.");
  }
  try {
    const titre = `${brand.name} — commande ${euros(centimes)} €`;
    // Produit déjà créé à ce prix (mémoire perdue, essai précédent) : on le reprend.
    const liste = await listerProduits(k);
    let id = String(
      liste.find((x) => x.title === titre && Math.round(Number(x.price) * 100) === centimes)?.id ?? "",
    );
    if (!id) {
      const r = await appelCommas<{ id?: string }>(k, "/public-api/checkout-sessions", {
        method: "POST",
        body: {
          product: { title: titre, description: `Commande ${brand.name}` },
          amount_cents: centimes,
          type: "onetime_reusable",
        },
      });
      id = String(r.data.id ?? "");
      if (r.status >= 400 || !id) {
        console.error("[commas] produit non créé :", r.status, JSON.stringify(r.brut).slice(0, 300));
        throw new Error("Commas a refusé la création du produit.");
      }
    }
    const handle = await handleCommas(k, id && liste.some((x) => handleDe(x.payment_link)) ? liste : undefined);
    if (!handle) throw new Error("Identifiant boutique Commas introuvable.");
    const p = { id, handle };
    const grille = await read<Grille>(CLE_PRODUITS, {});
    await write(CLE_PRODUITS, { ...grille, [cle]: p });
    return p;
  } catch (e) {
    await releaseLock(`commas_produit_${cle}`);
    throw e;
  }
}

/** Secret de session du formulaire intégré : un par compte, réutilisable. */
export async function secretCommas(k: ClesCommas, produitId: string): Promise<string> {
  const cle = `commas_session_${k.empreinte}`;
  const connu = await read<string>(cle, "");
  if (connu) return connu;
  const r = await appelCommas<{ checkout_session_secret?: string }>(k, "/public-api/checkout-sessions/embedded", {
    method: "POST",
    body: { product_id: produitId, metadata: { boutique: brand.name } },
  });
  const s = String(r.data.checkout_session_secret ?? "");
  if (!s) {
    console.error("[commas] session non créée :", r.status, JSON.stringify(r.brut).slice(0, 300));
    throw new Error("Commas a refusé la session de paiement.");
  }
  await write(cle, s);
  return s;
}

/* ─────────────── Transactions ─────────────── */

export interface TransactionCommas {
  id?: number | string;
  transaction_date?: string;
  amount?: number;
  fan?: { id?: string; name?: string; email?: string };
  product?: { id?: string; price?: string };
  service?: { id?: string; price?: string };
  refunds?: unknown[];
}

export async function lireTransactionCommas(k: ClesCommas, id: string): Promise<TransactionCommas | null> {
  const r = await appelCommas<TransactionCommas>(k, `/public-api/transactions/${encodeURIComponent(id)}`);
  return r.status === 200 && r.data && (r.data.id !== undefined || r.data.amount !== undefined) ? r.data : null;
}

/* ─────────────── Brouillon, commande, clientes ─────────────── */

export interface BrouillonCommas {
  at: string;
  live: boolean;
  /** Produit (donc montant) attendu pour CE paiement. */
  produitId: string;
  draft?: CheckoutDraft;
  done?: boolean;
  orderId?: string;
}
export const cleBrouillonCommas = (ref: string) => `pending_commas_${ref}`;

/** Clientes ayant payé par Commas : base de la refacturation. */
export interface ClienteCommas {
  email: string;
  nom: string;
  live: boolean;
  dernierAchat: string;
  depenseCents: number;
}
export const CLE_CLIENTES_COMMAS = "commas_clientes";

async function memoriserCliente(b: BrouillonCommas) {
  const d = b.draft!;
  const email = d.email.trim().toLowerCase();
  if (!email) return;
  const liste = await read<ClienteCommas[]>(CLE_CLIENTES_COMMAS, []);
  const avant = liste.find((c) => c.email === email && c.live === b.live);
  const fiche: ClienteCommas = {
    email,
    nom: d.customer,
    live: b.live,
    dernierAchat: new Date().toISOString(),
    depenseCents: (avant?.depenseCents ?? 0) + d.total,
  };
  await write(CLE_CLIENTES_COMMAS, [fiche, ...liste.filter((c) => c !== avant)].slice(0, 5000));
}

/**
 * Vérifie qu'un paiement Commas correspond bien à CE brouillon : même produit
 * (donc même montant), réglé APRÈS la mise à l'abri du brouillon, et jamais
 * déjà utilisé pour une autre commande. Sans ces trois contrôles, un ancien
 * paiement au même prix pourrait « payer » une nouvelle commande.
 */
export function controleCommas(
  b: BrouillonCommas,
  p: { produitId?: string; montant?: number; date?: string },
): string | null {
  if (p.produitId && p.produitId !== b.produitId) return "produit différent";
  if (typeof p.montant === "number" && b.draft && Math.abs(Math.round(p.montant * 100) - b.draft.total) > 1)
    return `montant ${p.montant} ≠ ${b.draft.total / 100}`;
  if (p.date && Date.parse(p.date) < Date.parse(b.at) - 60_000) return "paiement antérieur au brouillon";
  return null;
}

/** Crée la commande une seule fois, que l'appel vienne du navigateur ou du webhook. */
export async function commandeCommas(ref: string, pspRef: string): Promise<{ orderId?: string; pending?: true; error?: string }> {
  const b = await read<BrouillonCommas | null>(cleBrouillonCommas(ref), null);
  if (!b?.draft) return { error: "Brouillon introuvable." };
  if (b.done && b.orderId) return { orderId: b.orderId };
  const draft = b.draft;
  const res = await createOrderOnce(`commas_${ref}`, cleBrouillonCommas(ref), async () => {
    const commandes = await read<Order[]>("orders", []);
    if (commandes.some((o) => o.pspRef === pspRef)) throw new Error(`paiement Commas déjà utilisé : ${pspRef}`);
    const { id } = await createOrder({
      customer: draft.customer,
      email: draft.email,
      address: draft.address,
      items: draft.items,
      total: draft.total,
      subtotal: draft.subtotal,
      discounts: draft.discounts,
      psp: b.live ? "Commas" : "Commas (test)",
      phone: draft.phone,
      pspRef,
      source: draft.source,
      mesure: b.live ? draft.mesure : { refus: true },
    });
    return id;
  });
  if (res.orderId) {
    await write(cleBrouillonCommas(ref), { ...b, done: true, orderId: res.orderId });
    await memoriserCliente(b).catch((e) => console.error("[commas] cliente non mémorisée :", e));
  }
  return res;
}

/* ─────────────── Préparation automatique (admin) ─────────────── */

/**
 * Lancée à l'enregistrement dans /admin/payments : vérifie la clé, puis
 * branche le webhook signé du filet de sécurité. Commas ne renvoie le
 * secret de signature qu'à la création : un abonnement déjà présent sans
 * secret connu est donc supprimé puis recréé.
 */
export async function preparerCommas(
  mode: "test" | "live",
  cred: Record<string, string>,
): Promise<{ error?: string; extra?: Record<string, string> }> {
  const k = clesCommas(mode, cred);
  const verif = await appelCommas(k, "/public-api/products?per_page=1");
  if (verif.status === 401 || verif.status === 403) {
    return { error: `Clé API refusée par Commas. Vérifie qu'il s'agit bien de la clé ${mode === "live" ? "de PRODUCTION" : "SANDBOX"}.` };
  }
  if (verif.status >= 500 || verif.status === 0) return { error: "Commas ne répond pas. Réessaie dans un instant." };

  const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");
  if (!site.startsWith("https://")) return { extra: {} };
  const url = `${site}/api/webhooks/commas`;
  if (cred[k.webhookIdField] && cred[k.webhookSecretField]) return { extra: {} };

  type Abonnement = { id?: string | number; webhook_url?: string; secret_key?: string };
  const liste = await appelCommas<Abonnement[]>(k, "/public-api/webhook-subscriptions");
  for (const a of Array.isArray(liste.data) ? liste.data : []) {
    if (a.webhook_url === url && a.id !== undefined) {
      await appelCommas(k, `/public-api/webhook-subscriptions/${a.id}`, { method: "DELETE" });
    }
  }
  const cree = await appelCommas<Abonnement>(k, "/public-api/webhook-subscriptions", {
    method: "POST",
    body: { webhook_url: url, event_types: ["payment.succeeded"] },
  });
  if (!cree.data.id || !cree.data.secret_key) {
    console.error("[commas] webhook non créé :", cree.status, JSON.stringify(cree.brut).slice(0, 300));
    return { error: "Clé valide, mais le webhook de rattrapage n'a pas pu être créé. Réessaie." };
  }
  return { extra: { [k.webhookIdField]: String(cree.data.id), [k.webhookSecretField]: cree.data.secret_key } };
}
