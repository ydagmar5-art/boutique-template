import "server-only";

/**
 * Préparation automatique de Square, lancée à l'enregistrement dans
 * /admin/payments : on vérifie les clés auprès de Square, puis on crée
 * (ou retrouve) l'abonnement webhook du filet de sécurité et on garde sa
 * clé de signature. Le marchand n'a rien d'autre à faire que coller ses
 * trois identifiants dans l'admin.
 */
import { clesSquare, SQUARE_VERSION as VERSION } from "@/lib/payments/square-cles";

export async function preparerSquare(
  mode: "test" | "live",
  cred: Record<string, string>,
): Promise<{ error?: string; avertissement?: string; extra?: Record<string, string> }> {
  const k = clesSquare(mode, cred);
  const api = k.api;
  const H = { Authorization: `Bearer ${k.accessToken}`, "Content-Type": "application/json", "Square-Version": VERSION };
  const appel = async (chemin: string, init?: RequestInit) => {
    const r = await fetch(`${api}${chemin}`, { ...init, headers: H, cache: "no-store", signal: AbortSignal.timeout(15_000) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };

  // 1. Clés et point de vente.
  const loc = await appel(`/v2/locations/${encodeURIComponent(k.locationId)}`);
  if (loc.status === 401) {
    return { error: `Access token refusé par Square. Vérifie qu'il s'agit bien du jeton ${mode === "live" ? "de PRODUCTION" : "SANDBOX"}.` };
  }
  if (loc.status === 404 || !loc.data.location) {
    return { error: "Location ID introuvable sur ce compte Square." };
  }
  const caps: string[] = loc.data.location.capabilities ?? [];
  const l = loc.data.location;
  /* Compte pas encore validé par Square : on prépare tout quand même
     (webhook, Apple Pay), seule l'ACTIVATION sera refusée. */
  const avertissement =
    l.status !== "ACTIVE" || !caps.includes("CREDIT_CARD_PROCESSING")
      ? `Clés enregistrées, mais Square n'autorise pas encore ce compte à encaisser par carte (capacités : ${caps.length ? caps.join(", ") : "aucune"}). Termine la vérification du compte dans le tableau de bord Square (identité, activité, IBAN) ; dès que Square valide, active Square ici.`
      : undefined;
  if (avertissement) console.warn("[square] point de vente :", l.id, l.status, l.country, JSON.stringify(caps));

  const site = (process.env.NEXT_PUBLIC_SITE_URL || "").replace(/\/$/, "");
  if (!site.startsWith("https://")) return { error: "Adresse du site inconnue (NEXT_PUBLIC_SITE_URL)." };

  // 2. Apple Pay : enregistrement du domaine chez Square (production et sandbox).
  const apple = await enregistrerApplePay(appel, new URL(site).hostname);
  const noteApple = apple === "VERIFIED" ? " Apple Pay : domaine validé ✓." : apple ? ` Apple Pay : pas encore validé (${apple}).` : "";

  // 3. Webhook de rattrapage.
  const url = `${site}/api/webhooks/square`;
  const avert = avertissement ? avertissement + noteApple : undefined;
  if (cred[k.webhookUrlField] === url && cred[k.webhookKeyField]) return { avertissement: avert };

  const liste = await appel("/v2/webhooks/subscriptions");
  let sub = (liste.data.subscriptions ?? []).find((s: { notification_url?: string }) => s.notification_url === url);
  if (sub?.id && !sub.signature_key) sub = (await appel(`/v2/webhooks/subscriptions/${sub.id}`)).data.subscription ?? sub;
  if (!sub) {
    const cree = await appel("/v2/webhooks/subscriptions", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: crypto.randomUUID(),
        subscription: { name: "Commandes boutique", event_types: ["payment.created", "payment.updated"], notification_url: url, api_version: VERSION },
      }),
    });
    sub = cree.data.subscription;
    if (!sub) {
      console.error("[square] webhook :", JSON.stringify(cree.data.errors));
      return { error: "Clés valides, mais Square refuse de créer le webhook de rattrapage. Réessaie dans un instant." };
    }
  }
  if (!sub.signature_key) return { error: "Webhook créé, mais sa clé de signature est illisible. Réessaie." };
  return { avertissement: avert, extra: { [k.webhookUrlField]: url, [k.webhookKeyField]: sub.signature_key } };
}

/**
 * Fait vérifier le domaine par Apple via Square. Le fichier de vérification
 * est celui de la passerelle ACTIVE (une seule URL possible) : on force celui
 * de Square quelques instants, le temps de la vérification. Non bloquant :
 * sans Apple Pay, la carte et Google Pay restent disponibles.
 */
async function enregistrerApplePay(
  appel: (chemin: string, init?: RequestInit) => Promise<{ status: number; data: any }>, // eslint-disable-line @typescript-eslint/no-explicit-any
  domaine: string,
): Promise<string> {
  const { write } = await import("@/lib/db/store");
  await write("apple_pay_force", { psp: "square", until: Date.now() + 3 * 60_000 });
  try {
    const r = await appel("/v2/apple-pay/domains", { method: "POST", body: JSON.stringify({ domain_name: domaine }) });
    if (r.data.status === "VERIFIED") console.info("[square] Apple Pay vérifié pour", domaine);
    else console.error("[square] Apple Pay non vérifié :", domaine, JSON.stringify(r.data.errors ?? r.data));
    await write("square_apple_pay", { domaine, statut: r.data.status ?? "ERREUR", at: new Date().toISOString(), erreur: r.data.errors?.[0]?.detail });
    return r.data.status === "VERIFIED" ? "VERIFIED" : String(r.data.errors?.[0]?.detail ?? r.data.status ?? "erreur inconnue");
  } catch (e) {
    console.error("[square] Apple Pay :", e);
    return "Square injoignable";
  } finally {
    await write("apple_pay_force", null);
  }
}
