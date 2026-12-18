"use server";

import { revalidatePath } from "next/cache";
import { read, write } from "@/lib/db/store";
import { PAYMENT_PROVIDERS } from "@/lib/payments/providers";
import { getSession } from "@/lib/auth/session";
import { clesSquare } from "@/lib/payments/square-cles";

export interface GatewaySaved {
  enabled: boolean;
  mode: "test" | "live";
  /** Champs non-secrets renvoyés au client. */
  values: Record<string, string>;
  /** Clés des champs secrets renseignés (valeur jamais renvoyée). */
  secretsSet: string[];
}

const KEY = "gateways";
type GatewayStore = Record<string, { enabled: boolean; mode: "test" | "live"; credentials: Record<string, string> }>;

/** Renvoie l'état des passerelles SANS exposer les secrets en clair. */
export async function getGateways(): Promise<Record<string, GatewaySaved>> {
  const store = await read<GatewayStore>(KEY, {});
  const out: Record<string, GatewaySaved> = {};
  for (const [id, cfg] of Object.entries(store)) {
    const provider = PAYMENT_PROVIDERS[id];
    if (!provider) continue;
    const secretKeys = new Set(
      [...provider.fields.test, ...provider.fields.live]
        .filter((f) => f.secret)
        .map((f) => f.key),
    );
    const values: Record<string, string> = {};
    const secretsSet: string[] = [];
    for (const [k, v] of Object.entries(cfg.credentials || {})) {
      if (!v) continue;
      // Clés posées automatiquement (webhooks) : secrètes elles aussi, même
      // si elles ne figurent pas dans les champs de saisie.
      if (secretKeys.has(k) || /webhook.*key|secret|token/i.test(k)) secretsSet.push(k);
      else values[k] = v;
    }
    out[id] = { enabled: cfg.enabled, mode: cfg.mode, values, secretsSet };
  }
  return out;
}

export async function saveGateway(
  id: string,
  data: { enabled: boolean; mode: "test" | "live"; credentials: Record<string, string> },
): Promise<{ ok: boolean; error?: string }> {
  // Action serveur = point d'entrée public : réservée à l'admin connecté.
  const session = await getSession();
  if (session?.role !== "admin") return { ok: false, error: "Session expirée, reconnecte-toi." };
  const store = await read<GatewayStore>(KEY, {});
  const prev = store[id]?.credentials || {};
  // Conserve les secrets déjà enregistrés si le champ est laissé vide.
  const merged: Record<string, string> = { ...prev };
  for (const [k, v] of Object.entries(data.credentials)) {
    if (v) merged[k] = v;
  }
  // ── On n'active pas une passerelle qui ne peut pas encaisser ──
  // Depuis qu'une seule passerelle est active à la fois, il n'y a plus de
  // repli : activer un processeur sans ses clés couperait purement et
  // simplement les ventes, sans que personne ne s'en aperçoive.
  if (data.enabled) {
    const missing = (PAYMENT_PROVIDERS[id]?.fields[data.mode] ?? [])
      .filter((f) => !merged[f.key])
      .map((f) => f.label);
    if (missing.length) {
      return {
        ok: false,
        error: `Renseignez d'abord : ${missing.join(", ")}.`,
      };
    }
  }

  // Square : clés vérifiées et webhook de rattrapage branché automatiquement.
  const sq = id === "square" ? clesSquare(data.mode, merged) : null;
  if (sq && sq.accessToken && sq.locationId) {
    const avant = clesSquare(data.mode, prev);
    const changees = (["accessToken", "locationId", "applicationId"] as const).some((k) => sq[k] !== avant[k]);
    if (changees) {
      delete merged[sq.webhookUrlField];
      delete merged[sq.webhookKeyField];
    }
    try {
      const { preparerSquare } = await import("@/lib/payments/square-setup");
      const r = await preparerSquare(data.mode, merged);
      if (r.error) return { ok: false, error: r.error };
      Object.assign(merged, r.extra ?? {});
      if (r.avertissement) {
        // Compte pas encore validé : on garde les clés, on n'active pas.
        store[id] = { enabled: false, mode: data.mode, credentials: merged };
        await write(KEY, store);
        revalidatePath("/admin/payments");
        return { ok: false, error: r.avertissement };
      }
    } catch (e) {
      console.error("[square] préparation :", e);
      return { ok: false, error: "Square ne répond pas. Réessaie dans un instant." };
    }
  }

  // Paybyrd : clé vérifiée et webhook de rattrapage branché automatiquement.
  if (id === "paybyrd") {
    const { clesPaybyrd, preparerPaybyrd } = await import("@/lib/payments/paybyrd");
    const k = clesPaybyrd(data.mode, merged);
    if (k.apiKey) {
      if (k.apiKey !== clesPaybyrd(data.mode, prev).apiKey) {
        delete merged[k.webhookIdField];
        delete merged[k.webhookKeyField];
      }
      try {
        const r = await preparerPaybyrd(data.mode, merged);
        if (r.error) return { ok: false, error: r.error };
        Object.assign(merged, r.extra ?? {});
      } catch (e) {
        console.error("[paybyrd] préparation :", e);
        return { ok: false, error: "Paybyrd ne répond pas. Réessaie dans un instant." };
      }
    }
  }

  // Commas : clé vérifiée et webhook signé branché automatiquement.
  if (id === "commas") {
    const { clesCommas, preparerCommas } = await import("@/lib/payments/commas");
    const k = clesCommas(data.mode, merged);
    if (k.apiKey) {
      if (k.apiKey !== clesCommas(data.mode, prev).apiKey) {
        delete merged[k.webhookIdField];
        delete merged[k.webhookSecretField];
      }
      try {
        const r = await preparerCommas(data.mode, merged);
        if (r.error) return { ok: false, error: r.error };
        Object.assign(merged, r.extra ?? {});
      } catch (e) {
        console.error("[commas] préparation :", e);
        return { ok: false, error: "Commas ne répond pas. Réessaie dans un instant." };
      }
    }
  }

  store[id] = { enabled: data.enabled, mode: data.mode, credentials: merged };

  // ── Une seule passerelle active à la fois ──
  // La boutique encaisse avec UN processeur ; en activer plusieurs n'apporte
  // rien et crée un piège (c'est le premier de la liste qui l'emporte, pas le
  // dernier activé). Activer une passerelle éteint donc les autres.
  // Sauf quand la rotation automatique tourne : ses passerelles doivent
  // rester activées ensemble pour prendre le relais (cf. rotation.ts).
  const { lireRotation } = await import("@/lib/payments/rotation");
  const rot = await lireRotation();
  if (data.enabled && !(rot.actif && rot.ordre.some((e) => e.id === id))) {
    for (const other of Object.keys(store)) {
      if (other !== id) store[other] = { ...store[other], enabled: false };
    }
  }

  // Une passerelle hors rotation activée à la main coupe la rotation : sinon
  // la boutique n'encaisserait pas avec celle que l'on vient d'activer.
  if (data.enabled && rot.actif && !rot.ordre.some((e) => e.id === id)) {
    await write("rotation", { ...rot, actif: false });
  }

  await write(KEY, store);
  revalidatePath("/admin/payments");
  revalidatePath("/checkout");
  return { ok: true };
}
