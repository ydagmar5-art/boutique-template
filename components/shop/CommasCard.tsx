"use client";

import { useEffect, useRef, useState } from "react";
import { brand } from "@/config/brand.config";
import { confirmerCommas, ouvrirCommas, reserverCommas } from "@/lib/actions/checkout";
import type { CheckoutDraft } from "@/lib/actions/checkout";
import type { OrderItem } from "@/lib/db/seed";

/**
 * Formulaire de paiement Commas intégré à la page.
 *
 * L'iframe (embedded.fanbasis.io) ne garde que la carte et les
 * portefeuilles : produit, e-mail, nom et adresse y sont MASQUÉS et
 * pré-remplis depuis notre formulaire. Son bouton est masqué aussi : c'est
 * notre « Payer » qui la soumet (`submitForm`).
 *
 * Le SDK vient de notre propre paquet (@fanbasis/checkout-core), jamais
 * d'un CDN, et ne charge aucun script tiers dans la page.
 *
 * L'iframe ne se monte qu'une fois les coordonnées complètes (on en a
 * besoin pour la pré-remplir), et se reconstruit si elles changent.
 */

type Checkout = {
  on: (e: string, f: (d: never) => void) => void;
  attachToElement: (el: HTMLElement) => void;
  init: () => Promise<void>;
  destroy: () => void;
  submitForm: () => void;
  isFormReady: () => boolean;
  /** Détruit l'iframe ET retire nos écouteurs (destroy() les laisse en place). */
  cleanup?: () => void;
};

type Resultat = { orderId?: string; error?: string; handled?: true };
export type PayerCommas = (draft: CheckoutDraft) => Promise<Resultat>;

const hex = (c: string, repli: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : repli);

export default function CommasCard({
  test,
  items,
  promoCode,
  formValide,
  getDraft,
  onReady,
  onUnavailable,
}: {
  test: boolean;
  items: OrderItem[];
  promoCode?: string;
  formValide?: boolean;
  getDraft?: () => CheckoutDraft | null;
  onReady: (payer: PayerCommas) => void;
  onUnavailable?: (raison: string) => void;
}) {
  const conteneur = useRef<HTMLDivElement>(null);
  const instance = useRef<Checkout | null>(null);
  const refPaiement = useRef<string>("");
  const enCours = useRef<{ ok: (r: Resultat) => void } | null>(null);
  /* Pendant un paiement, le tunnel fige son formulaire : le brouillon lu
     alors est vide. Sans ce verrou, l'iframe serait détruite au moment même
     où on lui demande de payer (« Checkout iframe is not initialized »). */
  const paiement = useRef(false);
  const derniereCle = useRef("");
  const [etat, setEtat] = useState<"attente" | "chargement" | "pret">("attente");

  /* Identité + panier : quand elle change, l'iframe est reconstruite. */
  const lu = formValide ? getDraft?.() : null;
  const draftFige = useRef<CheckoutDraft | null>(null);
  const draft = paiement.current ? draftFige.current : lu;
  if (!paiement.current) draftFige.current = lu ?? null;
  const cleCalculee = draft
    ? JSON.stringify([
        draft.email, draft.firstName, draft.lastName, draft.street, draft.zip, draft.city,
        items.map((i) => [i.slug, i.variantId, i.qty]), promoCode ?? "",
      ])
    : "";
  const cle = paiement.current ? derniereCle.current : cleCalculee;
  derniereCle.current = cle;

  useEffect(() => {
    if (!cle || !draft) {
      setEtat("attente");
      return;
    }
    let annule = false;
    setEtat("chargement");
    const delai = setTimeout(async () => {
      const o = await ouvrirCommas({ items, promoCode, email: draft.email, ref: refPaiement.current }).catch(
        () => ({ error: "Le paiement par carte n'a pas pu se charger." }) as const,
      );
      if (annule) return;
      if (!("ref" in o) || !o.ref || !o.productId || !o.secret || !o.creatorId) {
        onUnavailable?.(("error" in o && o.error) || "Commas indisponible.");
        return;
      }
      refPaiement.current = o.ref;
      const { PaymentCheckout } = await import("@fanbasis/checkout-core");
      if (annule || !conteneur.current) return;
      const c = brand.colors;
      const checkout = PaymentCheckout.create({
        creatorId: o.creatorId,
        productId: o.productId,
        checkoutSessionSecret: o.secret,
        environment: o.environment ?? "sandbox",
        showSubmitButton: false,
        metadata: { ref: o.ref, boutique: brand.name },
        // Le SDK ne transmet pas la hauteur du formulaire : hauteur fixe,
        // mesurée sur la carte + l'option « Enregistrer » de Link.
        containerOptions: { width: "100%", height: "700px" },
        theme: {
          theme: "light",
          show_product_info: false,
          product_layout: "above",
          show_coupon_row: false,
          show_headings: false,
          accent_color: hex(c.primary, "#111111"),
          background_color: hex(c.bg, "#FFFFFF"),
          surface_color: hex(c.bg, "#FFFFFF"),
          border_color: hex(c.border, "#E0E0E0"),
          input_background_color: hex(c.bg, "#FFFFFF"),
          label_color: hex(c.ink, "#111111"),
          heading_color: hex(c.ink, "#111111"),
          secondary_color: hex(c.muted, "#666666"),
          prefill: {
            email: draft.email,
            first_name: draft.firstName,
            last_name: draft.lastName,
            address: {
              country: draft.country || "FR",
              line1: draft.street,
              city: draft.city,
              postal_code: draft.zip,
            },
          },
          fields: {
            email: { hide: true },
            first_name: { hide: true },
            last_name: { hide: true },
            phone: { hide: true },
            address: { hide: true },
          },
        },
      }) as unknown as Checkout;

      checkout.attachToElement(conteneur.current);
      // Écouteurs AVANT init() : sinon certains ne se déclenchent jamais.
      checkout.on("form:ready", () => !annule && setEtat("pret"));
      checkout.on("checkout:success", (async (d: { transactionId?: string }) => {
        const attente = enCours.current;
        enCours.current = null;
        const r = await confirmerCommas({ ref: o.ref!, transactionId: String(d?.transactionId ?? "") }).catch(
          () => ({ pending: true as const }),
        );
        if ("orderId" in r && r.orderId) return attente?.ok({ orderId: r.orderId });
        if ("error" in r && r.error) return attente?.ok({ error: r.error });
        // Paiement accepté, confirmation en route par le webhook.
        window.location.assign(`/checkout/commas-retour?ref=${o.ref}`);
        attente?.ok({ handled: true });
      }) as never);
      checkout.on("form:submission_error", ((d: { data?: { errorMessage?: string } }) => {
        const attente = enCours.current;
        enCours.current = null;
        attente?.ok({ error: d?.data?.errorMessage || "Paiement refusé. Vérifiez votre carte ou essayez-en une autre." });
      }) as never);
      checkout.on("checkout:error", ((e: { code?: string; message?: string }) => {
        console.error("[commas]", e?.code, e?.message);
        const attente = enCours.current;
        enCours.current = null;
        attente?.ok({ error: "Le paiement n'a pas pu être envoyé. Réessayez dans un instant." });
      }) as never);
      instance.current = checkout;
      checkout.init().catch(() => !annule && onUnavailable?.("Commas ne s'est pas chargé."));
    }, 700);

    return () => {
      annule = true;
      clearTimeout(delai);
      const i = instance.current;
      if (i) (i.cleanup ? i.cleanup() : i.destroy());
      instance.current = null;
      if (conteneur.current) conteneur.current.innerHTML = "";
    };
    // `cle` résume tout ce qui doit reconstruire l'iframe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cle]);

  useEffect(() => {
    onReady(async (d) => {
      const c = instance.current;
      if (!c || !refPaiement.current || !c.isFormReady()) {
        return { error: "Saisissez votre carte dans le formulaire de paiement." };
      }
      paiement.current = true;
      const fin = (r: Resultat) => {
        paiement.current = false;
        return r;
      };
      const r = await reserverCommas({ ref: refPaiement.current, draft: d }).catch(() => ({ error: "Le paiement n'a pas pu démarrer. Réessayez." }));
      if (r.error) return fin({ error: r.error });
      if (instance.current !== c) return fin({ error: "Le formulaire de paiement s'est rechargé. Saisissez à nouveau votre carte." });
      return new Promise<Resultat>((ok0) => {
        const ok = (x: Resultat) => ok0(fin(x));
        enCours.current = { ok };
        try {
          c.submitForm();
        } catch (e) {
          console.error("[commas] envoi :", e);
          enCours.current = null;
          ok({ error: "Le paiement n'a pas pu être envoyé. Réessayez dans un instant." });
          return;
        }
        // Sécurité : jamais de bouton bloqué indéfiniment.
        setTimeout(() => {
          if (enCours.current?.ok === ok) {
            enCours.current = null;
            ok({ error: "La banque met du temps à répondre. Si vous avez été débité, votre confirmation arrivera par e-mail ; sinon, réessayez." });
          }
        }, 180_000);
      });
    });
  }, [onReady]);

  return (
    <div>
      {test && (
        <p className="mb-3 rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white">
          Mode test Commas (sandbox) : aucun débit réel.
        </p>
      )}
      {etat === "attente" && (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-muted">
          Renseignez vos coordonnées ci-dessus : le paiement par carte s&apos;affiche ensuite ici.
        </p>
      )}
      {etat === "chargement" && (
        <div className="h-40 animate-pulse rounded-xl bg-surface" aria-label="Chargement du paiement" />
      )}
      <div ref={conteneur} className={etat === "attente" ? "hidden" : "min-h-[1px]"} />
      <p className="mt-3 text-xs text-muted">
        Paiement sécurisé par Commas · vos données carte ne transitent jamais par ce site. Sur votre relevé
        bancaire, le paiement apparaît au nom de COMMAS.COM.
      </p>
    </div>
  );
}
