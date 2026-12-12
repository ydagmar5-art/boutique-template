"use client";

import { useMemo, useState, useTransition } from "react";
import { brand } from "@/config/brand.config";
import { formatPrice } from "@/lib/products";
import {
  basculerExclusion,
  refacturer,
  type ClienteRefacturable,
} from "@/lib/actions/refacturation";
import type { Refacturation } from "@/lib/offres-privees";

const prix = (c: number) => formatPrice(c, brand.currency, brand.locale);
const date = (iso: string) =>
  iso ? new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—";

export default function RefacturationClient({
  clientes,
  historique,
}: {
  clientes: ClienteRefacturable[];
  historique: Refacturation[];
}) {
  const [coches, setCoches] = useState<Set<string>>(new Set());
  const [montant, setMontant] = useState("");
  const [motif, setMotif] = useState("");
  const [confirmer, setConfirmer] = useState(false);
  const [resultats, setResultats] = useState<Refacturation[] | null>(null);
  const [erreur, setErreur] = useState("");
  const [pending, start] = useTransition();

  const eligibles = useMemo(() => clientes.filter((c) => !c.exclu), [clientes]);
  const montantCents = Math.round(Number(montant.replace(",", ".")) * 100);
  const montantOk = Number.isFinite(montantCents) && montantCents >= 100 && montantCents <= 100_000;
  const nb = coches.size;

  const basculer = (email: string) =>
    setCoches((s) => {
      const n = new Set(s);
      if (n.has(email)) n.delete(email);
      else n.add(email);
      return n;
    });

  const lancer = () => {
    setErreur("");
    start(async () => {
      try {
        const r = await refacturer({
          emails: [...coches],
          montantCents,
          motif,
          lot: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        });
        setResultats(r);
        setCoches(new Set());
        setConfirmer(false);
      } catch (e) {
        setErreur(e instanceof Error ? e.message : "Échec.");
      }
    });
  };

  return (
    <div className="space-y-10">
      <section className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <table className="w-full min-w-[44rem] text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider text-muted">
              <th className="px-4 py-3">
                <input
                  type="checkbox"
                  aria-label="Tout cocher"
                  checked={nb > 0 && nb === eligibles.length}
                  onChange={(e) => setCoches(new Set(e.target.checked ? eligibles.map((c) => c.email) : []))}
                />
              </th>
              <th className="px-4 py-3 font-medium">Client</th>
              <th className="px-4 py-3 font-medium">Carte</th>
              <th className="px-4 py-3 font-medium">Dernier achat</th>
              <th className="px-4 py-3 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {clientes.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted">
                  Aucun client avec une carte enregistrée pour l&apos;instant.
                </td>
              </tr>
            )}
            {clientes.map((c) => {
              const ok = !c.exclu;
              return (
                <tr key={c.email} className={`border-t border-line ${c.exclu ? "opacity-50" : ""}`}>
                  <td className="px-4 py-3">
                    <input
                      type="checkbox"
                      aria-label={`Sélectionner ${c.email}`}
                      disabled={!ok}
                      checked={coches.has(c.email)}
                      onChange={() => basculer(c.email)}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium">{c.nom || "—"}</div>
                    <div className="text-xs text-muted">{c.email}</div>
                  </td>
                  <td className="px-4 py-3 text-muted">{c.carte}</td>
                  <td className="px-4 py-3 text-muted">
                    {date(c.dernierAchat)} · {prix(c.depenseCents)}
                  </td>
                  <td className="px-4 py-3 text-right text-xs">
                    <button
                      className="underline hover:text-secondary"
                      onClick={() => start(() => basculerExclusion(c.email, !c.exclu))}
                    >
                      {c.exclu ? "Réintégrer" : "Exclure"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-4 font-heading text-xl">Débiter les clients cochés</h2>
        <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
          <label className="text-sm">
            <span className="mb-1 block text-xs text-muted">Montant (€)</span>
            <input
              inputMode="decimal"
              value={montant}
              onChange={(e) => { setMontant(e.target.value); setConfirmer(false); }}
              placeholder="39,90"
              className="w-full rounded-lg border border-line bg-bg px-3 py-2"
            />
          </label>
          <label className="text-sm">
            <span className="mb-1 block text-xs text-muted">Libellé (visible dans Whop)</span>
            <input
              value={motif}
              onChange={(e) => setMotif(e.target.value)}
              placeholder={`Offre privée ${brand.name}`}
              maxLength={120}
              className="w-full rounded-lg border border-line bg-bg px-3 py-2"
            />
          </label>
        </div>

        {!confirmer ? (
          <button
            disabled={!nb || !montantOk || pending}
            onClick={() => setConfirmer(true)}
            className="mt-5 rounded-full bg-ink px-6 py-3 text-sm font-medium text-bg disabled:opacity-40"
          >
            Préparer le débit ({nb} client{nb > 1 ? "s" : ""})
          </button>
        ) : (
          <div className="mt-5 rounded-xl border border-secondary/40 bg-bg p-4 text-sm">
            <p>
              Tu vas débiter <strong>{prix(montantCents)}</strong> sur la carte de{" "}
              <strong>{nb} client{nb > 1 ? "s" : ""}</strong>, soit{" "}
              <strong>{prix(montantCents * nb)}</strong> au total. Ce débit est réel et immédiat.
            </p>
            <div className="mt-4 flex gap-3">
              <button
                disabled={pending}
                onClick={lancer}
                className="rounded-full bg-secondary px-6 py-3 text-sm font-medium text-bg disabled:opacity-50"
              >
                {pending ? "Débit en cours…" : "Confirmer le débit"}
              </button>
              <button disabled={pending} onClick={() => setConfirmer(false)} className="text-sm underline">
                Annuler
              </button>
            </div>
          </div>
        )}
        {erreur && <p className="mt-3 text-sm text-secondary">{erreur}</p>}
        {resultats && (
          <ul className="mt-5 space-y-1 text-sm">
            {resultats.map((r) => (
              <li key={r.email}>
                <span className={r.statut === "payé" ? "text-organic" : r.statut === "échec" ? "text-secondary" : ""}>
                  {r.statut === "payé" ? "✓" : r.statut === "échec" ? "✗" : "…"}
                </span>{" "}
                {r.email} — {r.statut}
                {r.erreur ? ` (${r.erreur})` : ""}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-4 font-heading text-xl">Historique</h2>
        {historique.length === 0 ? (
          <p className="text-sm text-muted">Aucune refacturation pour l&apos;instant.</p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[40rem] text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-muted">
                  <th className="px-4 py-3 font-medium">Date</th>
                  <th className="px-4 py-3 font-medium">Client</th>
                  <th className="px-4 py-3 font-medium">Libellé</th>
                  <th className="px-4 py-3 font-medium">Statut</th>
                  <th className="px-4 py-3 text-right font-medium">Montant</th>
                </tr>
              </thead>
              <tbody>
                {historique.slice(0, 300).map((h, i) => (
                  <tr key={`${h.lot}-${h.email}-${i}`} className="border-t border-line">
                    <td className="px-4 py-3 text-muted">{date(h.at)}</td>
                    <td className="px-4 py-3">{h.nom || h.email}</td>
                    <td className="px-4 py-3 text-muted">{h.motif}</td>
                    <td className="px-4 py-3 text-xs">
                      {h.statut}
                      {h.erreur ? ` — ${h.erreur}` : ""}
                    </td>
                    <td className="px-4 py-3 text-right">{prix(h.montantCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
