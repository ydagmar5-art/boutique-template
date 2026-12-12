import { listerClientes, listerHistorique } from "@/lib/actions/refacturation";
import RefacturationClient from "@/components/admin/RefacturationClient";

export const dynamic = "force-dynamic";

export default async function AdminRefacturation() {
  let erreur = "";
  const [clientes, historique] = await Promise.all([
    listerClientes().catch((e: Error) => {
      erreur = e.message;
      return [];
    }),
    listerHistorique(),
  ]);
  return (
    <div>
      <header className="mb-8">
        <h1 className="font-heading text-3xl">Refacturation</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Débite la carte enregistrée chez Whop des clients cochés, au montant
          choisi. Aucune commande n&apos;est créée sur le site : seul
          l&apos;historique ci-dessous est tenu.
        </p>
      </header>
      {erreur && <p className="mb-6 text-sm text-secondary">{erreur}</p>}
      <RefacturationClient clientes={clientes} historique={historique} />
    </div>
  );
}
