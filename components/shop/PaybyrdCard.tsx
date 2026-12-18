"use client";

import { useEffect, useRef, useState } from "react";
import { brand } from "@/config/brand.config";

/**
 * Champs carte Paybyrd (Card Collect v3).
 *
 * Chaque champ est une iframe servie par pci-components.paybyrd.com : la
 * carte ne passe jamais par notre page (PCI SAQ A). `tokeniser` rend un
 * jeton éphémère, débité ensuite côté serveur (`payPaybyrd`).
 *
 * ⚠️ Les identifiants `cc-holder`, `cc-number`, `cc-expiration-date` et
 * `cc-cvc` sont imposés par la bibliothèque : un seul formulaire Paybyrd
 * par page.
 */

type CardCollect = {
  cardCollect_submit: () => Promise<{
    status?: number;
    ok?: boolean;
    data?: { tokenId?: string; last4?: string; brand?: string };
    tokenId?: string;
    errors?: Record<string, string>;
    message?: string;
  }>;
  destroy?: () => void;
};

export type Tokeniser = () => Promise<{ tokenId?: string; error?: string }>;

const champ = "h-12 w-full overflow-hidden rounded-xl border border-line bg-surface";

export default function PaybyrdCard({
  test,
  onReady,
  onUnavailable,
}: {
  test: boolean;
  onReady: (tokeniser: Tokeniser) => void;
  onUnavailable?: (raison: string) => void;
}) {
  const cc = useRef<CardCollect | null>(null);
  const [pret, setPret] = useState(false);
  const pretRef = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    let annule = false;
    const minuteur = setTimeout(() => {
      if (!pretRef.current && !annule) onUnavailable?.("Paybyrd ne s'est pas chargé.");
    }, 20_000);

    (async () => {
      try {
        /* ⚠️ Le point d'entrée du paquet (`dist/cardCollect.js`) n'existe pas
           dans la version publiée : on charge sa version CommonJS. */
        const mod = (await import(
          // @ts-expect-error fichier JS sans déclaration de type
          "@paybyrd/card-collect/dist/cardCollect-web.js"
        )) as { default?: unknown };
        const brut = mod.default as { default?: unknown } | undefined;
        const CardCollect = (brut?.default ?? brut ?? mod) as (o: Record<string, unknown>) => Promise<unknown>;
        if (annule) return;
        const c = brand.colors;
        const instance = (await CardCollect({
          displayErrors: true,
          validateOnFrame: false,
          css: `input{font-size:16px;color:${c.ink};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:0 16px;height:46px;border:0;background:transparent;outline:none;width:100%;box-sizing:border-box}input::placeholder{color:${c.muted}}`,
          i18nMessages: {
            requiredField: "Champ obligatoire",
            invalidCardNumber: "Numéro de carte invalide",
            invalidExpirationDate: "Date invalide",
            expiredCard: "Carte expirée",
            invalidCVV: "Code de sécurité invalide",
            holderName: "Nom sur la carte",
            cardNumber: "Numéro de carte",
            expDate: "MM/AA",
            cvv: "CVV",
          },
          onCardCollectFrameLoaded: () => {
            if (annule) return;
            pretRef.current = true;
            setPret(true);
          },
        })) as unknown as CardCollect;
        if (annule) {
          instance.destroy?.();
          return;
        }
        cc.current = instance;
        onReadyRef.current(async () => {
          if (!cc.current) return { error: "Le paiement n'est pas prêt. Rechargez la page." };
          try {
            const r = await cc.current.cardCollect_submit();
            const tokenId = r?.data?.tokenId ?? r?.tokenId;
            if (tokenId) return { tokenId };
            const err = r?.errors ? Object.values(r.errors)[0] : undefined;
            return { error: err || "Vérifiez les informations de votre carte." };
          } catch (e) {
            const msg =
              e && typeof e === "object" && "errors" in e
                ? Object.values((e as { errors: Record<string, string> }).errors ?? {})[0]
                : undefined;
            return { error: msg || "Vérifiez les informations de votre carte." };
          }
        });
      } catch (e) {
        console.error("[paybyrd] chargement :", e);
        if (!annule) onUnavailable?.("Paybyrd ne s'est pas chargé.");
      }
    })();

    return () => {
      annule = true;
      clearTimeout(minuteur);
      cc.current?.destroy?.();
      cc.current = null;
      // Retire aussi les iframes déjà posées (double montage en développement).
      for (const id of ["cc-number", "cc-expiration-date", "cc-cvc", "cc-holder"]) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = "";
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      {test && (
        <p className="mb-3 rounded-lg bg-black px-3 py-2 text-xs text-white">
          Mode test Paybyrd : aucun débit réel.
        </p>
      )}
      <span className="mb-1 block text-xs font-medium text-muted">Carte bancaire</span>
      <div className="space-y-3">
        <div id="cc-number" className={champ} />
        <div className="grid grid-cols-2 gap-3">
          <div id="cc-expiration-date" className={champ} />
          <div id="cc-cvc" className={champ} />
        </div>
        <div id="cc-holder" className={champ} />
      </div>
      {!pret && <p className="mt-2 text-xs text-muted">Chargement du paiement sécurisé…</p>}
      <p className="mt-3 text-xs text-muted">
        Paiement chiffré par Paybyrd · vos données carte ne transitent jamais par ce site. Votre
        carte est conservée de façon sécurisée par Paybyrd pour vos prochains achats.
      </p>
    </div>
  );
}
