import { lireJournalEmails } from "@/lib/emails";
import { envoyerTest, relancerMaintenant } from "@/lib/actions/emails-admin";

export const dynamic = "force-dynamic";

const quand = (iso: string) =>
  new Date(iso).toLocaleString("fr-FR", {
    timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });

export default async function AdminEmails() {
  const journal = await lireJournalEmails();
  const enAttente = journal.filter((e) => e.statut === "en attente").length;
  const echecs = journal.filter((e) => e.statut === "échec").length;

  return (
    <div>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-heading text-3xl">E-mails envoyés</h1>
          <p className="mt-1 text-sm text-muted">
            Chaque e-mail parti du site (confirmations, expéditions, notifications).
            Un e-mail en échec est retenté automatiquement pendant 48 h.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
        <form
          action={async () => {
            "use server";
            await envoyerTest();
          }}
        >
          <button className="rounded-full border border-line px-5 py-2.5 text-sm">
            Envoyer un e-mail de test
          </button>
        </form>
        {(enAttente > 0 || echecs > 0) && (
          <form
            action={async () => {
              "use server";
              await relancerMaintenant();
            }}
          >
            <button className="rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-bg">
              Renvoyer maintenant ({enAttente} en attente)
            </button>
          </form>
        )}
        </div>
      </header>

      {echecs > 0 && (
        <p className="mb-6 rounded-xl border border-secondary/40 bg-surface p-4 text-sm text-secondary">
          {echecs} e-mail{echecs > 1 ? "s" : ""} n&apos;a pas pu partir en 48 h : écris au client à la main.
        </p>
      )}

      <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <table className="w-full min-w-[40rem] text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider text-muted">
              <th className="px-4 py-3 font-medium">Date</th>
              <th className="px-4 py-3 font-medium">Destinataire</th>
              <th className="px-4 py-3 font-medium">Objet</th>
              <th className="px-4 py-3 font-medium">Statut</th>
            </tr>
          </thead>
          <tbody>
            {journal.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-muted">
                  Aucun e-mail enregistré pour l&apos;instant.
                </td>
              </tr>
            )}
            {journal.slice(0, 300).map((e) => (
              <tr key={e.id} className="border-t border-line">
                <td className="whitespace-nowrap px-4 py-3 text-muted">{quand(e.at)}</td>
                <td className="px-4 py-3">{e.to}</td>
                <td className="px-4 py-3 text-muted">{e.subject}</td>
                <td className="px-4 py-3 text-xs">
                  <span
                    className={
                      e.statut === "envoyé" ? "text-organic" : e.statut === "échec" ? "text-secondary" : ""
                    }
                  >
                    {e.statut === "envoyé" ? "✓ Envoyé" : e.statut === "échec" ? "✗ Échec" : "… En attente"}
                  </span>
                  {e.tentatives > 1 && <span className="text-muted"> · {e.tentatives} essais</span>}
                  {e.erreur && e.statut !== "envoyé" && (
                    <div className="mt-0.5 text-muted">{e.erreur.slice(0, 80)}</div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
