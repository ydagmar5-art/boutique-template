import { brand } from "@/config/brand.config";
import { getSession } from "@/lib/auth/session";
import { PAYMENT_PROVIDERS } from "@/lib/payments/providers";
import { publicConfigFor } from "@/lib/payments/public-config";
import { getGateways } from "@/lib/actions/settings";
import { firstEnabledGateway } from "@/lib/payments/gateway-store";
import { reconcilierWhopSiNecessaire } from "@/lib/payments/reconciliation";
import CheckoutClient, { type ActivePayment } from "@/components/shop/CheckoutClient";

export const dynamic = "force-dynamic";

/**
 * ⚠️ ZOOM DÉSACTIVÉ SUR CETTE PAGE UNIQUEMENT.
 *
 * Sur iPhone, toucher un champ dont le texte fait moins de 16 px déclenche un
 * zoom automatique : la page grossit, déborde, et la cliente doit la faire
 * glisser de gauche à droite pour finir de saisir son adresse. Nos champs sont
 * passés à 16 px, mais ceux de la CARTE vivent dans l'iframe de Whop, dont nous
 * ne maîtrisons pas la typographie.
 *
 * Ce réglage verrouille donc l'échelle pour tout l'écran de paiement, iframe
 * comprise. Il ne s'applique qu'ici : sur les fiches produit et le reste du
 * site, le zoom au doigt reste disponible.
 */
export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
};

export default async function CheckoutPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; apercu?: string }>;
}) {
  const { error, apercu } = await searchParams;
  /* Rattrapage des ventes Whop encaissées sans commande : réveillé par le
     trafic, au plus une fois toutes les 5 minutes (cf. reconciliation.ts). */
  await reconcilierWhopSiNecessaire();
  const saved = await getGateways();
  /* Aperçu admin : /checkout?apercu=square (ou commas) affiche la passerelle (même désactivé,
     dans son mode, sandbox compris) à l'admin connecté SEULEMENT. Les
     clientes continuent de payer avec la passerelle active. */
  const apercuId = apercu === "square" || apercu === "paybyrd" || apercu === "commas" ? apercu : null;
  const apercuAdmin = !!apercuId && !!saved[apercuId] && (await getSession())?.role === "admin";
  // Passerelle active : rotation automatique si elle est en marche, sinon la
  // première activée (cf. gateway-store.ts).
  const activeId = apercuAdmin ? apercuId! : (await firstEnabledGateway(brand.payments))?.id;

  let active: ActivePayment | null = null;
  if (activeId) {
    const gateway = saved[activeId];
    // Un PSP s'affiche sur place s'il expose une config publique exploitable.
    // Clés incomplètes ou PSP sans champs hébergés (Genome) → redirection : le
    // repli est toujours le mode le plus sûr, jamais un widget mort.
    const config = publicConfigFor(
      activeId,
      gateway?.values,
      gateway?.mode === "live" ? "live" : "test",
      gateway?.secretsSet,
    );

    active = {
      id: activeId,
      name: PAYMENT_PROVIDERS[activeId]?.name ?? activeId,
      mode: activeId === "test" ? "test" : config ? "embedded" : "redirect",
      config: config ?? {},
    };
  }

  // Un paiement PSP qui échoue renvoie le client ici avec ?error=…
  return (
    <>
      {apercuAdmin && (
        <p className="bg-black px-4 py-2 text-center text-sm text-white">
          Aperçu admin : paiement {PAYMENT_PROVIDERS[apercuId!]?.name} en mode {saved[apercuId!]?.mode === "live" ? "PRODUCTION (débit réel)" : "sandbox (aucun débit)"} — visible par toi seul.
        </p>
      )}
      <CheckoutClient payment={active} initialError={error ?? ""} />
    </>
  );
}
