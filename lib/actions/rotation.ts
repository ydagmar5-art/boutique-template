"use server";

import { revalidatePath } from "next/cache";
import { read, write } from "@/lib/db/store";
import { getSession } from "@/lib/auth/session";
import { brand } from "@/config/brand.config";
import { PAYMENT_PROVIDERS } from "@/lib/payments/providers";
import {
  lireRotation,
  indexEffectif,
  indexSuivant,
  type Rotation,
} from "@/lib/payments/rotation";

type GatewayStore = Record<string, { enabled: boolean; mode: "test" | "live"; credentials: Record<string, string> }>;

export interface EtatRotation {
  actif: boolean;
  ordre: { id: string; nom: string; seuilEuros: number; mode: "test" | "live"; utilisable: boolean }[];
  /** Passerelles configurées (clés présentes) qu'on peut ajouter à la rotation. */
  disponibles: { id: string; nom: string; mode: "test" | "live" }[];
  enCours: { id: string; nom: string; cumulEuros: number; seuilEuros: number; depuis: string } | null;
  suivante: { id: string; nom: string } | null;
}

const nom = (id: string) => PAYMENT_PROVIDERS[id]?.name ?? id;

function configuree(store: GatewayStore, id: string): boolean {
  const cfg = store[id];
  if (!cfg) return false;
  const champs = PAYMENT_PROVIDERS[id]?.fields[cfg.mode] ?? [];
  return champs.length > 0 && champs.every((f) => !!cfg.credentials?.[f.key]);
}

async function admin(): Promise<boolean> {
  return (await getSession())?.role === "admin";
}

export async function etatRotation(): Promise<EtatRotation | null> {
  if (!(await admin())) return null;
  const r = await lireRotation();
  const store = await read<GatewayStore>("gateways", {});
  const i = r.ordre.length ? indexEffectif(r, store) : -1;
  const j = i >= 0 ? indexSuivant(r, store, i) : -1;
  return {
    actif: r.actif,
    ordre: r.ordre.map((e) => ({
      id: e.id,
      nom: nom(e.id),
      seuilEuros: e.seuil / 100,
      mode: store[e.id]?.mode ?? "test",
      utilisable: configuree(store, e.id),
    })),
    disponibles: brand.payments
      .filter((id) => id !== "test" && configuree(store, id))
      .map((id) => ({ id, nom: nom(id), mode: store[id].mode })),
    enCours:
      i >= 0
        ? {
            id: r.ordre[i].id,
            nom: nom(r.ordre[i].id),
            cumulEuros: (i === r.courant ? r.cumul : 0) / 100,
            seuilEuros: r.ordre[i].seuil / 100,
            depuis: r.depuis,
          }
        : null,
    suivante: j >= 0 && j !== i ? { id: r.ordre[j].id, nom: nom(r.ordre[j].id) } : null,
  };
}

/**
 * Enregistre l'ordre et les plafonds, et met la rotation en marche ou à l'arrêt.
 * En marche : les passerelles de la rotation sont activées, les autres éteintes.
 * À l'arrêt : seule la passerelle en cours reste activée.
 */
export async function enregistrerRotation(input: {
  actif: boolean;
  ordre: { id: string; seuilEuros: number }[];
}): Promise<{ ok: boolean; error?: string }> {
  if (!(await admin())) return { ok: false, error: "Session expirée, reconnecte-toi." };
  const store = await read<GatewayStore>("gateways", {});
  const vus = new Set<string>();
  const ordre = [];
  for (const e of input.ordre) {
    if (vus.has(e.id) || !PAYMENT_PROVIDERS[e.id] || e.id === "test") continue;
    vus.add(e.id);
    const seuil = Math.round(Number(e.seuilEuros) * 100);
    if (!Number.isFinite(seuil) || seuil < 100) {
      return { ok: false, error: `Plafond invalide pour ${nom(e.id)} (1 € minimum).` };
    }
    if (!configuree(store, e.id)) {
      return { ok: false, error: `${nom(e.id)} n'a pas toutes ses clés : renseigne-les plus bas d'abord.` };
    }
    ordre.push({ id: e.id, seuil });
  }
  if (input.actif && ordre.length < 2) {
    return { ok: false, error: "Il faut au moins 2 passerelles pour faire une rotation." };
  }

  const avant = await lireRotation();
  // La passerelle en cours reste la même si elle fait toujours partie de la liste.
  const idEnCours = avant.ordre.length ? avant.ordre[indexEffectif(avant, store)]?.id : undefined;
  let courant = ordre.findIndex((e) => e.id === idEnCours);
  const garde = courant >= 0;
  if (!garde) courant = 0;
  const r: Rotation = {
    actif: input.actif,
    ordre,
    courant,
    cumul: garde ? avant.cumul : 0,
    depuis: garde ? avant.depuis : new Date().toISOString(),
  };

  if (input.actif) {
    for (const id of Object.keys(store)) {
      store[id] = { ...store[id], enabled: ordre.some((e) => e.id === id) };
    }
  } else if (avant.actif) {
    // On repasse à une seule passerelle : celle qui encaissait.
    const garder = idEnCours ?? ordre[0]?.id;
    if (garder) {
      for (const id of Object.keys(store)) store[id] = { ...store[id], enabled: id === garder };
    }
  }
  await write("gateways", store);
  await write("rotation", r);
  revalidatePath("/admin/payments");
  revalidatePath("/checkout");
  return { ok: true };
}

/** Passe tout de suite à la passerelle suivante (compteur remis à zéro). */
export async function passerALaSuivante(): Promise<{ ok: boolean; error?: string }> {
  if (!(await admin())) return { ok: false, error: "Session expirée, reconnecte-toi." };
  const r = await lireRotation();
  const store = await read<GatewayStore>("gateways", {});
  const i = indexEffectif(r, store);
  const j = i >= 0 ? indexSuivant(r, store, i) : -1;
  if (j < 0 || j === i) return { ok: false, error: "Aucune autre passerelle utilisable." };
  await write("rotation", { ...r, courant: j, cumul: 0, depuis: new Date().toISOString() });
  revalidatePath("/admin/payments");
  revalidatePath("/checkout");
  return { ok: true };
}

/** Remet à zéro le compteur de la passerelle en cours. */
export async function remettreCompteurAZero(): Promise<{ ok: boolean }> {
  if (!(await admin())) return { ok: false };
  const r = await lireRotation();
  await write("rotation", { ...r, cumul: 0, depuis: new Date().toISOString() });
  revalidatePath("/admin/payments");
  return { ok: true };
}
