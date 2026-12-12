import "server-only";
import { createHash } from "node:crypto";
import type { MesureClient } from "@/lib/analytics/ga-serveur";
import { getPixels } from "@/lib/actions/pixels";

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  API CONVERSIONS META — l'achat part AUSSI du serveur            ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Le pixel du navigateur perd une partie des achats : bloqueur de pub,
 * page de confirmation jamais atteinte (3-D Secure, onglet fermé). Le
 * serveur envoie donc l'achat à Meta dès que la commande existe.
 *
 * ⚠️ DÉDOUBLONNAGE : même nom (`Purchase`) et même `event_id` (le numéro de
 * commande) que l'achat du pixel (`pixelTrack` → `eventID`). Sans ça, chaque
 * vente vue par les deux canaux est comptée deux fois et le ROAS est faux.
 *
 * ⚠️ CONSENTEMENT : refus (ou fenêtre sans réponse) = RIEN ne part chez
 * Meta, comme pour Google (`ga-serveur.ts`). Envoyer l'e-mail haché d'une
 * cliente qui a refusé les traceurs serait un manquement au RGPD.
 *
 * ⚠️ PRODUCTION SEULEMENT : un serveur local ne touche jamais les
 * statistiques réelles.
 *
 * Réglages (variables d'environnement) :
 *   META_CAPI_TOKEN        jeton d'accès de l'API Conversions (secret)
 *   META_TEST_EVENT_CODE   facultatif : code « TEST… » du gestionnaire
 *                          d'événements, pour voir les envois dans l'onglet
 *                          « Tester les événements ». À VIDER ensuite.
 * L'identifiant du pixel vient de /admin/pixels (champ Meta).
 */

export interface AchatMeta {
  orderId: string;
  value: number;
  currency: string;
  email?: string;
  phone?: string;
  customer?: string;
  address?: string;
  items: { id: string; quantity: number; price: number }[];
  mesure?: MesureClient;
}

function enProduction(): boolean {
  if (process.env.VERCEL_ENV) return process.env.VERCEL_ENV === "production";
  return process.env.NODE_ENV === "production";
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const norm = (v?: string) =>
  (v ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

/** Téléphone au format international sans « + » (06… → 336…). */
function telephone(v?: string): string {
  let d = (v ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.length === 10 && d.startsWith("0")) d = `33${d.slice(1)}`;
  return d;
}

export async function envoyerAchatMeta(achat: AchatMeta): Promise<boolean> {
  const jeton = process.env.META_CAPI_TOKEN?.trim();
  if (!enProduction() || !jeton) return false;
  if (!achat.mesure || achat.mesure.refus) return false;

  const pixel = (await getPixels().catch(() => null))?.meta?.trim();
  if (!pixel) return false;

  const [prenom, ...reste] = (achat.customer ?? "").trim().split(/\s+/);
  const nom = reste.join(" ");
  // Adresse au format « rue, 75008 Paris ».
  const m = (achat.address ?? "").match(/(\d{5})\s+([^,]+)$/);
  const user_data: Record<string, unknown> = {
    ...(achat.email ? { em: [sha(norm(achat.email))] } : {}),
    ...(telephone(achat.phone) ? { ph: [sha(telephone(achat.phone))] } : {}),
    ...(prenom ? { fn: [sha(norm(prenom))] } : {}),
    ...(nom ? { ln: [sha(norm(nom))] } : {}),
    ...(m ? { zp: [sha(m[1])], ct: [sha(norm(m[2]).replace(/[^a-z]/g, ""))] } : {}),
    country: [sha("fr")],
    external_id: [sha(norm(achat.email) || achat.orderId)],
    ...(achat.mesure.ip ? { client_ip_address: achat.mesure.ip } : {}),
    ...(achat.mesure.ua ? { client_user_agent: achat.mesure.ua } : {}),
    ...(achat.mesure.fbp ? { fbp: achat.mesure.fbp } : {}),
    ...(achat.mesure.fbc ? { fbc: achat.mesure.fbc } : {}),
  };

  const site = (process.env.NEXT_PUBLIC_SITE_URL || "").replace(/\/$/, "");
  const corps: Record<string, unknown> = {
    data: [
      {
        event_name: "Purchase",
        event_time: Math.floor(Date.now() / 1000),
        event_id: achat.orderId,
        action_source: "website",
        event_source_url: `${site}/checkout`,
        user_data,
        custom_data: {
          currency: achat.currency,
          value: achat.value,
          order_id: achat.orderId,
          content_type: "product",
          content_ids: achat.items.map((i) => i.id),
          contents: achat.items.map((i) => ({ id: i.id, quantity: i.quantity, item_price: i.price })),
          num_items: achat.items.reduce((n, i) => n + i.quantity, 0),
        },
      },
    ],
  };
  const test = process.env.META_TEST_EVENT_CODE?.trim();
  if (test) corps.test_event_code = test;

  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pixel)}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jeton}` },
      body: JSON.stringify(corps),
    });
    if (!res.ok) {
      console.error("[meta capi] refus", res.status, (await res.text()).slice(0, 300));
      return false;
    }
    console.log(`[meta capi] achat ${achat.orderId} envoyé${test ? " (test)" : ""}`);
    return true;
  } catch (e) {
    console.error("[meta capi]", e);
    return false;
  }
}
