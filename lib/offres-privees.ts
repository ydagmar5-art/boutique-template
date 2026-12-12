/**
 * Refacturation (« rebill ») — repris de Maison Romy Paris (12/11/2026).
 *
 * /admin/refacturation débite la carte enregistrée chez Whop des clients
 * cochés, au montant choisi. AUCUNE commande n'est créée sur le site : seul un
 * historique est tenu (`refacturations`). L'accord des clients est géré par
 * le gérant, hors du site.
 */

export const CLE_EXCLUS = "refacturation_exclues";
export const CLE_HISTORIQUE = "refacturations";
export interface Refacturation {
  at: string;
  lot: string;
  email: string;
  nom: string;
  montantCents: number;
  motif: string;
  paymentId?: string;
  statut: "payé" | "en attente" | "échec";
  erreur?: string;
}
