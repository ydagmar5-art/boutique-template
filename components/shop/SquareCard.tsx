"use client";

import { useEffect, useRef, useState } from "react";
import { brand } from "@/config/brand.config";

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    Square?: any;
  }
}

function loadSdk(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Square) return resolve();
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error("SDK Square")));
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Impossible de charger le paiement sécurisé."));
    document.head.appendChild(s);
  });
}

const APPLE_SDK = "https://applepay.cdn-apple.com/jsapi/1.latest/apple-pay-sdk.js";

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.crossOrigin = "anonymous";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(src));
    document.head.appendChild(s);
  });
}

/** Safari dessine lui-même le bouton (`-apple-pay-button`). */
function natifSafari(): boolean {
  return typeof CSS !== "undefined" && CSS.supports("-webkit-appearance", "-apple-pay-button");
}

/** Coordonnées de l'acheteur, exigées par Square pour l'authentification forte. */
export interface SquareBuyer {
  /** Montant en CENTIMES. */
  amount: number;
  currency: string;
  givenName: string;
  familyName: string;
  email: string;
  addressLines: string[];
  city: string;
  postalCode: string;
  countryCode: string;
}

export type SquareConfirm = (buyer: SquareBuyer) => Promise<{
  token?: string;
  /** Preuve d'authentification 3-D Secure à joindre au débit (carte seulement). */
  verificationToken?: string;
  error?: string;
}>;

type Moyen = "carte" | "googlePay" | "applePay";

const euros = (c: number) => (c / 100).toFixed(2);

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  SQUARE EMBARQUÉ — carte, Google Pay, Apple Pay                  ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Tout passe par NOTRE formulaire : un clic sur Google Pay / Apple Pay
 * soumet le formulaire (champs obligatoires, CGV), et le tunnel appelle
 * `confirm` SANS `await` préalable (cf. CheckoutClient) — le geste de
 * l'utilisateur est donc encore valable quand `tokenize()` ouvre la feuille
 * du portefeuille. La commande est bâtie sur le formulaire, jamais sur
 * l'adresse du portefeuille (qui n'est que celle de facturation).
 *
 * ⚠️ Apple Pay n'apparaît que si le domaine est enregistré chez Square ET
 *    que Square est la passerelle active (fichier de vérification servi par
 *    `app/api/apple-pay/domain-association`).
 */
export default function SquareCard({
  applicationId,
  locationId,
  sandbox,
  amount,
  onReady,
}: {
  applicationId: string;
  locationId: string;
  sandbox: boolean;
  /** Montant en CENTIMES, pour la feuille Google Pay / Apple Pay. */
  amount: number;
  onReady: (confirm: SquareConfirm) => void;
}) {
  const carteRef = useRef<HTMLDivElement>(null);
  const googleRef = useRef<HTMLDivElement>(null);
  const moyen = useRef<Moyen>("carte");
  const demande = useRef<any>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [message, setMessage] = useState("");
  const [googleOk, setGoogleOk] = useState(false);
  const [appleOk, setAppleOk] = useState(false);
  const appleRef = useRef<any>(null);
  /* true : bouton officiel <apple-pay-button> du SDK (hors Safari) ;
     false : bouton natif Safari (`-apple-pay-button`). */
  const [boutonApple, setBoutonApple] = useState(false);

  /* Le montant de la feuille suit le panier (lots, code promo). */
  useEffect(() => {
    try {
      demande.current?.update({ total: { amount: euros(amount), label: brand.name } });
    } catch {
      /* ignore */
    }
  }, [amount]);

  /** Soumet NOTRE formulaire avec le portefeuille choisi (geste conservé). */
  const payerAvec = (m: Moyen) => (e: React.MouseEvent | React.KeyboardEvent) => {
    e.preventDefault();
    const form = (e.currentTarget as HTMLElement).closest("form");
    if (!form) return;
    moyen.current = m;
    form.requestSubmit();
    /* `confirm` a lu le moyen de façon synchrone : on revient à la carte,
       sinon un formulaire refusé (champ manquant) laisserait le portefeuille
       choisi pour le prochain clic sur « Payer ». */
    moyen.current = "carte";
  };

  useEffect(() => {
    let card: any;
    let google: any;
    let cancelled = false;
    const src = sandbox
      ? "https://sandbox.web.squarecdn.com/v1/square.js"
      : "https://web.squarecdn.com/v1/square.js";

    (async () => {
      try {
        await loadSdk(src);
        if (cancelled || !window.Square) return;
        const payments = window.Square.payments(applicationId, locationId);
        /* Le champ prend l'apparence des autres champs du formulaire
           (fond teinté, filet, rayon 12 px) : un champ carte « étranger »
           au reste de la page fait douter de la boutique. */
        const c = brand.colors;
        card = await payments.card({
          style: {
            ".input-container": { borderColor: c.border, borderWidth: "1px", borderRadius: "12px" },
            ".input-container.is-focus": { borderColor: c.primary },
            ".input-container.is-error": { borderColor: "#D14343" },
            input: { backgroundColor: c.surface, color: c.ink, fontSize: "14px" },
            "input::placeholder": { color: c.muted },
            ".message-text": { color: c.muted },
            ".message-icon": { color: c.muted },
            ".message-text.is-error": { color: "#D14343" },
            ".message-icon.is-error": { color: "#D14343" },
          },
        });
        await card.attach(carteRef.current);
        if (cancelled) return;

        const req = payments.paymentRequest({
          countryCode: "FR",
          currencyCode: brand.currency,
          total: { amount: euros(amount), label: brand.name },
        });
        demande.current = req;

        /* Portefeuilles : facultatifs. Indisponibles (navigateur, domaine
           non enregistré, compte) = simplement masqués, la carte reste. */
        try {
          google = await payments.googlePay(req);
          /* `short` : le logo seul, sans texte — sinon Google écrit
             « Buy with GPay » dans la langue du navigateur. */
          await google.attach(googleRef.current, { buttonColor: "black", buttonSizeMode: "fill", buttonType: "short" });
          if (!cancelled) setGoogleOk(true);
        } catch {
          google = null;
        }
        try {
          /* Apple Pay HORS de Safari (Chrome, Firefox, Edge sur Mac/PC) :
             le SDK JS d'Apple fournit `ApplePaySession` à ces navigateurs ;
             la cliente valide alors en scannant un QR code avec son iPhone.
             C'est ce qui fait apparaître Apple Pay dans Chrome chez Whop.
             Sans ce script, Square ne propose Apple Pay que dans Safari. */
          if (!("ApplePaySession" in window)) {
            await loadScript(APPLE_SDK).catch(() => undefined);
          }
          if (!cancelled) setBoutonApple(!natifSafari());
          const apple = await payments.applePay(req);
          appleRef.current = apple;
          if (!cancelled) setAppleOk(true);
        } catch {
          appleRef.current = null;
        }

        setStatus("ready");
        onReady((buyer) => {
          /* ⚠️ AUCUN `await` avant `tokenize()` d'un portefeuille : la feuille
             ne s'ouvre que pendant le geste de l'utilisateur. */
          const m = moyen.current;
          if (m === "googlePay" && google) return tokeniserPortefeuille(google);
          if (m === "applePay" && appleRef.current) return tokeniserPortefeuille(appleRef.current);
          return tokeniserCarte(payments, card, buyer);
        });
      } catch (e) {
        if (!cancelled) {
          setStatus("error");
          setMessage(e instanceof Error ? e.message : "Paiement indisponible.");
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const m of [card, google, appleRef.current]) {
        try {
          m?.destroy?.();
        } catch {
          /* ignore */
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applicationId, locationId, sandbox]);

  return (
    <div>
      {/* ⚠️ Toujours rendu (masqué au besoin) : Square attache son bouton
          Google Pay à CE nœud au montage, il ne doit jamais être recréé. */}
      <div className={googleOk || appleOk ? "mb-4 space-y-3" : "hidden"}>
        {appleOk && boutonApple && (
          <div
            onClickCapture={payerAvec("applePay")}
            className="sq-apple h-12 w-full cursor-pointer overflow-hidden rounded-full"
          >
            {/* eslint-disable-next-line @typescript-eslint/ban-ts-comment */}
            {/* @ts-ignore élément personnalisé du SDK Apple */}
            <apple-pay-button buttonstyle="black" type="plain" locale="fr-FR" />
          </div>
        )}
        {appleOk && !boutonApple && (
          <div
            role="button"
            tabIndex={0}
            aria-label="Payer avec Apple Pay"
            onClick={payerAvec("applePay")}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && payerAvec("applePay")(e)}
            className="h-12 w-full cursor-pointer overflow-hidden rounded-full"
            style={
              {
                WebkitAppearance: "-apple-pay-button",
                ApplePayButtonType: "plain",
                ApplePayButtonStyle: "black",
              } as unknown as React.CSSProperties
            }
          />
        )}
        {/* Le bouton Google Pay est dessiné par Square ; le clic est capté
            AVANT lui pour passer par notre formulaire. */}
        <div
          onClickCapture={payerAvec("googlePay")}
          className={googleOk ? "sq-portefeuille h-12 w-full overflow-hidden rounded-full" : "hidden"}
        >
          <div ref={googleRef} className="h-12 w-full" />
        </div>
        <div className="flex items-center gap-3 text-xs text-muted">
          <span className="h-px flex-1 bg-line" />
          ou par carte
          <span className="h-px flex-1 bg-line" />
        </div>
      </div>

      {/* Pas de cadre autour : le champ Square EST le champ, aligné sur les
          autres (libellé au-dessus, même rayon, même fond). */}
      <span className="mb-1 block text-xs font-medium text-muted">Carte bancaire</span>
      <div ref={carteRef} className="sq-champ min-h-[48px]" />
      {status === "loading" && (
        <p className="mt-2 text-xs text-muted">Chargement du paiement sécurisé…</p>
      )}
      {message && <p className="mt-2 text-sm text-secondary">{message}</p>}
      <p className="mt-3 flex items-center gap-2 text-xs text-muted">
        Paiement chiffré par Square · vos données carte ne transitent jamais par ce site.
      </p>
    </div>
  );
}

async function tokeniserPortefeuille(w: any) {
  try {
    const r = await w.tokenize();
    if (r.status === "OK") return { token: r.token as string };
    if (r.status === "Cancel") return { error: "Paiement annulé." };
    return { error: "Le paiement n'a pas abouti. Réessayez ou payez par carte." };
  } catch {
    return { error: "Le paiement n'a pas abouti. Réessayez ou payez par carte." };
  }
}

async function tokeniserCarte(payments: any, card: any, buyer: SquareBuyer) {
  const result = await card.tokenize();
  if (result.status !== "OK") {
    return { error: "Carte invalide, vérifiez les informations." };
  }
  const token = result.token as string;
  /* 3-D Secure / SCA — OBLIGATOIRE en Europe. Square affiche lui-même le
     défi. Sans ce jeton, la banque refuse ou la fraude reste à notre charge. */
  try {
    const verification = await payments.verifyBuyer(token, {
      amount: euros(buyer.amount),
      currencyCode: buyer.currency,
      intent: "CHARGE",
      billingContact: {
        givenName: buyer.givenName,
        familyName: buyer.familyName,
        email: buyer.email,
        addressLines: buyer.addressLines,
        city: buyer.city,
        postalCode: buyer.postalCode,
        countryCode: buyer.countryCode,
      },
    });
    return { token, verificationToken: verification?.token };
  } catch {
    return {
      error: "Authentification bancaire non aboutie. Réessayez ou utilisez une autre carte.",
    };
  }
}
