import { NextResponse } from "next/server";

/**
 * Suggestions d'adresse pour le tunnel de paiement.
 *
 * Source : la Base Adresse Nationale, servie gratuitement et sans clé par
 * l'IGN (Géoplateforme, `data.geopf.fr/geocodage`). Adresses françaises
 * uniquement.
 *
 * ⚠️ Appelée DEPUIS NOTRE SERVEUR, jamais depuis le navigateur : la page de
 * paiement ne doit charger aucun script ni appeler aucun domaine tiers
 * (règle du tunnel), et l'IP de la cliente n'est pas transmise à l'IGN.
 * Seul le texte tapé (une adresse partielle) part, sans nom ni e-mail.
 *
 * Pourquoi pas Google Places : payant au-delà d'un quota, clé et compte de
 * facturation obligatoires, et un script Google sur la page de paiement.
 */

export const dynamic = "force-dynamic";

type Feature = {
  properties: { label?: string; name?: string; postcode?: string; city?: string; type?: string };
};

export async function GET(req: Request) {
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 120);
  if (q.length < 4) return NextResponse.json([]);

  try {
    const url = new URL("https://data.geopf.fr/geocodage/search");
    url.searchParams.set("q", q);
    url.searchParams.set("autocomplete", "1");
    url.searchParams.set("index", "address");
    url.searchParams.set("limit", "5");
    const r = await fetch(url, { signal: AbortSignal.timeout(2500), cache: "no-store" });
    if (!r.ok) return NextResponse.json([]);
    const d = (await r.json()) as { features?: Feature[] };
    // ⚠️ Quand la base ne connaît que la RUE (type « street »), la
    // suggestion n'a pas de numéro : on reprend celui que la cliente a tapé,
    // sinon le colis partirait sans numéro de rue.
    const numero = q.match(/^\s*(\d+\s*(?:bis|ter|quater|[a-z])?)\b/i)?.[1]?.trim();
    const out = (d.features ?? [])
      .map((f) => f.properties)
      .filter((p) => p.name && p.postcode && p.city)
      .map((p) => {
        const rue = numero && p.type !== "housenumber" ? `${numero} ${p.name}` : p.name!;
        return { label: `${rue} ${p.postcode} ${p.city}`, rue, cp: p.postcode!, ville: p.city! };
      });
    return NextResponse.json(out, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch {
    // Service indisponible : la cliente tape son adresse à la main, rien ne bloque.
    return NextResponse.json([]);
  }
}
