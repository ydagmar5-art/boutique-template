"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  enregistrerRotation,
  passerALaSuivante,
  remettreCompteurAZero,
  type EtatRotation,
} from "@/lib/actions/rotation";

const euros = (n: number) =>
  n.toLocaleString("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: n % 1 ? 2 : 0 });

type Ligne = { id: string; nom: string; seuil: string; mode: "test" | "live"; utilisable: boolean };

export default function RotationPanel({ etat }: { etat: EtatRotation }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [actif, setActif] = useState(etat.actif);
  const [lignes, setLignes] = useState<Ligne[]>(() => depuisEtat(etat));
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);

  useEffect(() => {
    setActif(etat.actif);
    setLignes(depuisEtat(etat));
  }, [etat]);

  const ajoutables = etat.disponibles.filter((d) => !lignes.some((l) => l.id === d.id));

  const deplacer = (i: number, d: -1 | 1) =>
    setLignes((ls) => {
      const j = i + d;
      if (j < 0 || j >= ls.length) return ls;
      const c = [...ls];
      [c[i], c[j]] = [c[j], c[i]];
      return c;
    });

  const enregistrer = (prochainActif: boolean) =>
    start(async () => {
      const res = await enregistrerRotation({
        actif: prochainActif,
        ordre: lignes.map((l) => ({ id: l.id, seuilEuros: Number(l.seuil.replace(",", ".")) })),
      });
      if (!res.ok) {
        setActif(etat.actif);
        setMessage({ ok: false, texte: res.error ?? "Enregistrement impossible." });
        return;
      }
      setActif(prochainActif);
      setMessage({ ok: true, texte: prochainActif ? "Rotation en marche ✓" : "Enregistré ✓" });
      router.refresh();
    });

  const action = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      const res = await fn();
      setMessage(res.ok ? null : { ok: false, texte: res.error ?? "Impossible." });
      router.refresh();
    });

  const enCours = etat.enCours;
  const pct = enCours ? Math.min(100, Math.round((enCours.cumulEuros / enCours.seuilEuros) * 100)) : 0;

  return (
    <section className={`mb-6 rounded-2xl border bg-surface ${actif ? "border-primary/60" : "border-line"}`}>
      <div className="flex items-start justify-between gap-4 p-5">
        <div>
          <p className="font-medium">Rotation automatique des passerelles</p>
          <p className="mt-0.5 text-xs text-muted">
            Chaque passerelle encaisse jusqu&apos;à son plafond, puis la suivante prend le relais, en boucle.
            Seules les vraies ventes comptent (pas les commandes de test).
          </p>
        </div>
        <button
          onClick={() => enregistrer(!actif)}
          disabled={pending}
          role="switch"
          aria-checked={actif}
          aria-label="Activer la rotation automatique"
          className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${actif ? "bg-primary" : "bg-line"}`}
        >
          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${actif ? "left-[22px]" : "left-0.5"}`} />
        </button>
      </div>

      {etat.actif && enCours && (
        <div className="grid gap-3 border-t border-line p-5 sm:grid-cols-2">
          <div className="rounded-xl bg-halo/60 p-4">
            <p className="text-xs uppercase tracking-wide text-muted">Encaisse en ce moment</p>
            <p className="mt-1 font-heading text-xl">{enCours.nom}</p>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-1.5 text-xs text-muted">
              {euros(enCours.cumulEuros)} sur {euros(enCours.seuilEuros)} · reste{" "}
              {euros(Math.max(0, enCours.seuilEuros - enCours.cumulEuros))}
            </p>
          </div>
          <div className="rounded-xl bg-bg p-4">
            <p className="text-xs uppercase tracking-wide text-muted">Prochaine passerelle</p>
            <p className="mt-1 font-heading text-xl">{etat.suivante?.nom ?? "—"}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                onClick={() => action(passerALaSuivante)}
                disabled={pending || !etat.suivante}
                className="rounded-full border border-line px-3 py-1.5 text-xs hover:border-ink disabled:opacity-50"
              >
                Passer à la suivante maintenant
              </button>
              <button
                onClick={() => action(remettreCompteurAZero)}
                disabled={pending}
                className="rounded-full border border-line px-3 py-1.5 text-xs hover:border-ink disabled:opacity-50"
              >
                Remettre le compteur à zéro
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="border-t border-line p-5">
        <p className="mb-3 text-xs font-medium text-muted">Ordre et plafond de chaque passerelle</p>
        {lignes.length === 0 && (
          <p className="mb-3 text-sm text-muted">Ajoute au moins deux passerelles ci-dessous.</p>
        )}
        <ol className="space-y-2">
          {lignes.map((l, i) => {
            const courante = etat.actif && enCours?.id === l.id;
            return (
              <li
                key={l.id}
                className={`flex flex-wrap items-center gap-3 rounded-xl border px-3 py-2.5 ${courante ? "border-primary/60 bg-halo/40" : "border-line bg-bg"}`}
              >
                <span className="w-5 text-center text-sm text-muted">{i + 1}</span>
                <div className="min-w-[8rem] flex-1">
                  <p className="text-sm font-medium">
                    {l.nom}
                    {courante && <span className="ml-2 text-xs text-primary-dark">● en cours</span>}
                  </p>
                  <p className={`text-xs ${l.mode === "live" ? "text-muted" : "text-secondary"}`}>
                    {l.mode === "live" ? "Production" : "Mode test : aucun vrai paiement"}
                    {!l.utilisable && " · clés manquantes"}
                  </p>
                </div>
                <label className="flex items-center gap-1.5 text-sm">
                  <span className="text-xs text-muted">jusqu&apos;à</span>
                  <input
                    inputMode="decimal"
                    value={l.seuil}
                    onChange={(e) =>
                      setLignes((ls) => ls.map((x) => (x.id === l.id ? { ...x, seuil: e.target.value } : x)))
                    }
                    className="w-24 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-right text-sm outline-none focus:border-primary"
                    aria-label={`Plafond en euros pour ${l.nom}`}
                  />
                  <span>€</span>
                </label>
                <div className="flex items-center gap-1">
                  <button onClick={() => deplacer(i, -1)} disabled={i === 0} aria-label="Monter" className="rounded-lg border border-line px-2 py-1 text-xs disabled:opacity-30">↑</button>
                  <button onClick={() => deplacer(i, 1)} disabled={i === lignes.length - 1} aria-label="Descendre" className="rounded-lg border border-line px-2 py-1 text-xs disabled:opacity-30">↓</button>
                  <button
                    onClick={() => setLignes((ls) => ls.filter((x) => x.id !== l.id))}
                    aria-label={`Retirer ${l.nom}`}
                    className="rounded-lg border border-line px-2 py-1 text-xs text-muted hover:text-secondary"
                  >
                    Retirer
                  </button>
                </div>
              </li>
            );
          })}
        </ol>

        {ajoutables.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted">Ajouter :</span>
            {ajoutables.map((d) => (
              <button
                key={d.id}
                onClick={() => setLignes((ls) => [...ls, { id: d.id, nom: d.nom, seuil: "500", mode: d.mode, utilisable: true }])}
                className="rounded-full border border-line px-3 py-1 text-xs hover:border-ink"
              >
                + {d.nom}
                {d.mode === "test" && " (test)"}
              </button>
            ))}
          </div>
        )}
        {etat.disponibles.length < 2 && (
          <p className="mt-3 text-xs text-muted">
            Seules les passerelles dont les clés sont enregistrées peuvent entrer dans la rotation.
          </p>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            onClick={() => enregistrer(actif)}
            disabled={pending}
            className="rounded-full bg-ink px-6 py-2.5 text-sm font-medium text-bg hover:bg-primary-dark disabled:opacity-50"
          >
            {pending ? "…" : "Enregistrer l'ordre et les plafonds"}
          </button>
          {message && <span className={`text-sm ${message.ok ? "text-organic" : "text-secondary"}`}>{message.texte}</span>}
        </div>
        {actif && (
          <p className="mt-3 text-xs text-muted">
            Tant que la rotation tourne, les passerelles de la liste restent activées ensemble. Activer à la main une
            passerelle hors liste arrête la rotation.
          </p>
        )}
      </div>
    </section>
  );
}

function depuisEtat(e: EtatRotation): Ligne[] {
  return e.ordre.map((o) => ({
    id: o.id,
    nom: o.nom,
    seuil: String(o.seuilEuros).replace(".", ","),
    mode: o.mode,
    utilisable: o.utilisable,
  }));
}
