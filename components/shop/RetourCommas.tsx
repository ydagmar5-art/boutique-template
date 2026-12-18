"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useCart } from "@/lib/cart/store";
import { etatCommas } from "@/lib/actions/checkout";

/** Attend la confirmation du paiement Commas (webhook), vide le panier, affiche la commande. */
export default function RetourCommas({ reference }: { reference: string }) {
  const router = useRouter();
  const clear = useCart((s) => s.clear);
  const [attente, setAttente] = useState(false);
  const lance = useRef(false);

  useEffect(() => {
    if (lance.current) return;
    lance.current = true;
    (async () => {
      for (let essai = 0; essai < 20; essai++) {
        const r = await etatCommas(reference).catch(() => ({ pending: true as const }));
        if ("orderId" in r && r.orderId) {
          clear();
          router.replace(`/order/${r.orderId}`);
          return;
        }
        if ("error" in r && r.error) {
          router.replace(`/checkout?error=${encodeURIComponent(r.error)}`);
          return;
        }
        setAttente(essai >= 3);
        await new Promise((ok) => setTimeout(ok, 3000));
      }
    })();
  }, [reference, clear, router]);

  return (
    <div className="mx-auto max-w-md px-6 py-24 text-center">
      <p className="text-lg font-medium">Confirmation de votre paiement…</p>
      <p className="mt-3 text-sm text-muted">
        {attente
          ? "Votre banque met un peu de temps à répondre. Ne payez pas une seconde fois : votre confirmation arrivera par e-mail."
          : "Merci de patienter quelques secondes, ne fermez pas cette page."}
      </p>
    </div>
  );
}
