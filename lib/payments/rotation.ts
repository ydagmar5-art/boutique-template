import "server-only";
import { read, write, acquireLock, releaseLock } from "@/lib/db/store";
import { PAYMENT_PROVIDERS } from "@/lib/payments/providers";

/**
 * ROTATION AUTOMATIQUE DES PASSERELLES
 *
 * Répartit les encaissements sur plusieurs PSP : la passerelle en cours
 * encaisse jusqu'à son plafond (en euros), puis la suivante prend le relais,
 * et ainsi de suite en boucle.
 *
 * - Le plafond se compte sur les commandes RÉELLES (une commande « (test) » ou
 *   « (sandbox) » ne fait pas avancer la rotation).
 * - Une commande payée sur l'ancienne passerelle après la bascule (cliente
 *   restée sur la page de paiement) ne compte pas pour la nouvelle.
 * - Une passerelle désactivée ou sans clés est sautée : la rotation ne coupe
 *   jamais les ventes.
 */
export interface EtapeRotation {
  id: string;
  /** Plafond en centimes avant de passer à la suivante. */
  seuil: number;
}

export interface Rotation {
  actif: boolean;
  ordre: EtapeRotation[];
  /** Index dans `ordre` de la passerelle qui encaisse. */
  courant: number;
  /** Montant encaissé (centimes) par la passerelle en cours depuis `depuis`. */
  cumul: number;
  depuis: string;
}

export const ROTATION_VIDE: Rotation = { actif: false, ordre: [], courant: 0, cumul: 0, depuis: new Date(0).toISOString() };

type GatewayStore = Record<string, { enabled: boolean; mode: "test" | "live"; credentials: Record<string, string> }>;

export async function lireRotation(): Promise<Rotation> {
  const r = await read<Rotation>("rotation", ROTATION_VIDE);
  return { ...ROTATION_VIDE, ...r, ordre: Array.isArray(r?.ordre) ? r.ordre : [] };
}

/** Une passerelle peut encaisser : activée ET toutes ses clés présentes. */
export function utilisable(store: GatewayStore, id: string): boolean {
  const cfg = store[id];
  if (!cfg?.enabled) return false;
  const champs = PAYMENT_PROVIDERS[id]?.fields[cfg.mode] ?? [];
  return champs.every((f) => !!cfg.credentials?.[f.key]);
}

/**
 * Index de la passerelle qui encaisse réellement : la courante si elle est
 * utilisable, sinon la prochaine utilisable dans l'ordre. -1 si aucune.
 */
export function indexEffectif(r: Rotation, store: GatewayStore): number {
  const n = r.ordre.length;
  for (let k = 0; k < n; k++) {
    const i = (((r.courant + k) % n) + n) % n;
    if (utilisable(store, r.ordre[i].id)) return i;
  }
  return -1;
}

/** Index de la passerelle qui prendra le relais après `i`. */
export function indexSuivant(r: Rotation, store: GatewayStore, i: number): number {
  const n = r.ordre.length;
  for (let k = 1; k <= n; k++) {
    const j = (i + k) % n;
    if (utilisable(store, r.ordre[j].id)) return j;
  }
  return -1;
}

/** Passerelle choisie par la rotation, ou null si la rotation est coupée / vide. */
export async function passerelleRotation(store: GatewayStore): Promise<string | null> {
  const r = await lireRotation();
  if (!r.actif || r.ordre.length === 0) return null;
  const i = indexEffectif(r, store);
  return i >= 0 ? r.ordre[i].id : null;
}

/** Libellé de commande (« Square (sandbox) », « Viva.com »…) → identifiant de passerelle. */
export function pspVersId(psp: string): string | null {
  const p = psp.toLowerCase();
  for (const [id, prov] of Object.entries(PAYMENT_PROVIDERS)) {
    if (id === "test") continue;
    const nom = prov.name.toLowerCase().split(/[ (]/)[0];
    if (nom && p.startsWith(nom)) return id;
  }
  return null;
}

/**
 * Compte une commande payée dans la rotation, et bascule si le plafond est
 * atteint. Ne lève jamais : une commande est déjà encaissée à ce stade.
 */
export async function compterRotation(psp: string, total: number): Promise<void> {
  if (/\((test|sandbox)\)/i.test(psp)) return;
  const id = pspVersId(psp);
  if (!id) return;
  let verrou = false;
  try {
    for (let k = 0; k < 15 && !verrou; k++) {
      verrou = await acquireLock("rotation");
      if (!verrou) await new Promise((res) => setTimeout(res, 200));
    }
    const r = await lireRotation();
    if (!r.actif || r.ordre.length === 0) return;
    const store = await read<GatewayStore>("gateways", {});
    const i = indexEffectif(r, store);
    if (i < 0 || r.ordre[i].id !== id) return;
    // La courante était peut-être sautée (désactivée) : on recale l'index.
    if (i !== r.courant) {
      r.courant = i;
      r.cumul = 0;
    }
    r.cumul += total;
    if (r.cumul >= r.ordre[i].seuil) {
      const j = indexSuivant(r, store, i);
      if (j >= 0 && j !== i) {
        console.info(`[rotation] ${r.ordre[i].id} a atteint ${r.ordre[i].seuil / 100} € → ${r.ordre[j].id}`);
        r.courant = j;
      }
      // Une seule passerelle utilisable : on repart pour un tour sur elle.
      r.cumul = 0;
      r.depuis = new Date().toISOString();
    }
    await write("rotation", r);
  } catch (e) {
    console.error("[rotation] comptage impossible :", e);
  } finally {
    if (verrou) await releaseLock("rotation").catch(() => {});
  }
}
