"use server";

/**
 * Refacturation des cartes enregistrées chez Whop — voir `lib/offres-privees.ts`.
 *
 * ⚠️ Chaque action vérifie la session admin : une action serveur est
 *    appelable par n'importe qui connaissant son identifiant.
 * ⚠️ Jamais de débit réel pendant un test. Seule `listerClientes` se teste.
 */

import { revalidatePath } from "next/cache";
import { brand } from "@/config/brand.config";
import { getSession } from "@/lib/auth/session";
import { read, write } from "@/lib/db/store";
import { getGatewayConfig } from "@/lib/payments/gateway-store";
import { centimesWhop } from "@/lib/payments/montant-whop";
import { WHOP_PRODUCT_ID } from "@/config/whop";
import type { Order } from "@/lib/db/seed";
import { CLE_EXCLUS, CLE_HISTORIQUE, type Refacturation } from "@/lib/offres-privees";

const API = "https://api.whop.com";

async function exigerAdmin() {
  const s = await getSession();
  if (s?.role !== "admin") throw new Error("Accès refusé.");
}

const norm = (e: string) => e.trim().toLowerCase();

export interface ClienteRefacturable {
  email: string;
  nom: string;
  carte: string;
  memberId: string;
  paymentMethodId: string;
  dernierAchat: string;
  depenseCents: number;
  exclu: boolean;
}

type PaiementListe = {
  id: string;
  status?: string;
  member_id?: string | null;
  payment_method_id?: string | null;
  customer_email?: string | null;
  paid_at?: string | null;
  created_at?: string;
  total?: unknown;
  payment_instrument?: { display_name?: string } | null;
  billing_address?: { name?: string | null } | null;
};

async function config() {
  const cfg = await getGatewayConfig("whop");
  const cle = cfg?.credentials?.apiKey ?? "";
  const compte = (await read<{ id?: string }>("whop_company_id", {}))?.id ?? "";
  const produit = (cfg?.credentials?.productId || WHOP_PRODUCT_ID).trim();
  if (!cle || !compte) throw new Error("Whop n'est pas configuré (clé API ou compte manquant).");
  return { cle, compte, produit };
}

/** Tous les paiements Whop aboutis, groupés par e-mail (le plus récent gagne). */
export async function listerClientes(): Promise<ClienteRefacturable[]> {
  await exigerAdmin();
  const { cle, compte } = await config();

  const paiements: PaiementListe[] = [];
  let apres: string | null = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ account_id: compte, first: "100", statuses: "paid" });
    if (apres) qs.set("after", apres);
    const r = await fetch(`${API}/api/v1/payments?${qs}`, {
      headers: { Authorization: `Bearer ${cle}` },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw new Error(`Whop ne répond pas (HTTP ${r.status}).`);
    const j = (await r.json()) as {
      data?: PaiementListe[];
      page_info?: { has_next_page?: boolean; end_cursor?: string | null };
    };
    paiements.push(...(j.data ?? []));
    if (!j.page_info?.has_next_page || !j.page_info.end_cursor) break;
    apres = j.page_info.end_cursor;
  }

  const [exclus, commandes] = await Promise.all([
    read<string[]>(CLE_EXCLUS, []),
    read<Order[]>("orders", []),
  ]);
  const noms = new Map(commandes.map((o) => [norm(o.email), o.customer]));

  const parEmail = new Map<string, ClienteRefacturable>();
  for (const p of paiements) {
    const email = norm(p.customer_email ?? "");
    if (!email || !p.member_id || !p.payment_method_id) continue;
    const date = p.paid_at ?? p.created_at ?? "";
    const montant = centimesWhop(p.total) ?? 0;
    const deja = parEmail.get(email);
    if (deja) {
      deja.depenseCents += montant;
      if (date > deja.dernierAchat) {
        Object.assign(deja, {
          dernierAchat: date,
          memberId: p.member_id,
          paymentMethodId: p.payment_method_id,
          carte: p.payment_instrument?.display_name ?? deja.carte,
        });
      }
      continue;
    }
    parEmail.set(email, {
      email,
      nom: noms.get(email) ?? p.billing_address?.name ?? "",
      carte: p.payment_instrument?.display_name ?? "Carte",
      memberId: p.member_id,
      paymentMethodId: p.payment_method_id,
      dernierAchat: date,
      depenseCents: montant,
      exclu: exclus.map(norm).includes(email),
    });
  }
  return [...parEmail.values()].sort((a, b) => b.dernierAchat.localeCompare(a.dernierAchat));
}

export async function listerHistorique(): Promise<Refacturation[]> {
  await exigerAdmin();
  return read<Refacturation[]>(CLE_HISTORIQUE, []);
}

export async function basculerExclusion(email: string, exclure: boolean): Promise<void> {
  await exigerAdmin();
  const e = norm(email);
  const liste = (await read<string[]>(CLE_EXCLUS, [])).map(norm).filter((x) => x !== e);
  if (exclure) liste.push(e);
  await write(CLE_EXCLUS, liste);
  revalidatePath("/admin/refacturation");
}

/**
 * Débite la carte enregistrée de chaque client coché.
 *
 * Re-vérifie côté serveur (liste Whop relue, exclusion) : le
 * navigateur n'envoie que des e-mails et un montant. Clé d'idempotence par
 * lot et par client : un double clic ne débite pas deux fois.
 */
export async function refacturer(input: {
  emails: string[];
  montantCents: number;
  motif: string;
  lot: string;
}): Promise<Refacturation[]> {
  await exigerAdmin();
  const montant = Math.round(Number(input.montantCents));
  if (!Number.isFinite(montant) || montant < 100 || montant > 100_000) {
    throw new Error("Montant invalide (entre 1 € et 1 000 €).");
  }
  const motif = String(input.motif || "").trim().slice(0, 120) || `Offre privée ${brand.name}`;
  const lot = String(input.lot || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  if (!lot) throw new Error("Lot invalide.");

  const { cle, compte, produit } = await config();
  const clientes = new Map((await listerClientes()).map((c) => [c.email, c]));
  const resultats: Refacturation[] = [];

  for (const brut of [...new Set(input.emails.map(norm))].slice(0, 200)) {
    const c = clientes.get(brut);
    const base = {
      at: new Date().toISOString(),
      lot,
      email: brut,
      nom: c?.nom ?? "",
      montantCents: montant,
      motif,
    };
    if (!c) { resultats.push({ ...base, statut: "échec", erreur: "Aucune carte enregistrée." }); continue; }
    if (c.exclu) { resultats.push({ ...base, statut: "échec", erreur: "Client exclu." }); continue; }

    try {
      const res = await fetch(`${API}/api/v1/payments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cle}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `refac_${lot}_${brut}`.slice(0, 255),
        },
        body: JSON.stringify({
          account_id: compte,
          member_id: c.memberId,
          payment_method_id: c.paymentMethodId,
          off_session: true,
          variant: {
            product_id: produit,
            billing_type: "one_time",
            currency: "eur",
            initial_price: Number((montant / 100).toFixed(2)),
            force_create_new_plan: true,
            visibility: "quick_link",
            title: motif,
          },
          metadata: { refacturation: lot, motif },
        }),
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
      });
      const p = (await res.json().catch(() => ({}))) as {
        id?: string; status?: string; substatus?: string;
        failure_message?: string; error?: { message?: string };
      };
      const st = `${p.status ?? ""} ${p.substatus ?? ""}`.toLowerCase();
      if (!res.ok || !p.id) {
        resultats.push({ ...base, statut: "échec", erreur: p.error?.message ?? `HTTP ${res.status}` });
      } else if (st.includes("paid") || st.includes("succeeded")) {
        resultats.push({ ...base, statut: "payé", paymentId: p.id });
      } else if (st.includes("fail") || st.includes("void") || st.includes("cancel")) {
        resultats.push({ ...base, statut: "échec", paymentId: p.id, erreur: p.failure_message ?? "Refusé par la banque." });
      } else {
        resultats.push({ ...base, statut: "en attente", paymentId: p.id, erreur: p.failure_message });
      }
    } catch {
      resultats.push({ ...base, statut: "échec", erreur: "Whop n'a pas répondu — vérifier dans Whop avant de relancer." });
    }
  }

  const historique = await read<Refacturation[]>(CLE_HISTORIQUE, []);
  await write(CLE_HISTORIQUE, [...resultats, ...historique].slice(0, 2000));
  revalidatePath("/admin/refacturation");
  return resultats;
}
