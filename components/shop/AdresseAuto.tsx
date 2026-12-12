"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Champ « Adresse » avec suggestions (Base Adresse Nationale, via notre
 * route `/api/adresse` — aucun appel tiers depuis la page de paiement).
 *
 * Choisir une suggestion remplit aussi « Code postal » et « Ville » du même
 * formulaire, puis émet un événement `input` pour que la validation du
 * formulaire (`checkValidity`, qui déverrouille le paiement) se refasse.
 *
 * Le champ reste un champ libre : sans suggestion (adresse étrangère, service
 * indisponible), la cliente tape son adresse comme avant.
 */

type Suggestion = { label: string; rue: string; cp: string; ville: string };

export default function AdresseAuto() {
  const champ = useRef<HTMLInputElement>(null);
  const [liste, setListe] = useState<Suggestion[]>([]);
  const [ouvert, setOuvert] = useState(false);
  const [actif, setActif] = useState(-1);
  const minuteur = useRef<ReturnType<typeof setTimeout> | null>(null);
  const derniere = useRef(0);

  useEffect(() => () => {
    if (minuteur.current) clearTimeout(minuteur.current);
  }, []);

  const chercher = (q: string) => {
    if (minuteur.current) clearTimeout(minuteur.current);
    if (q.trim().length < 4) {
      setListe([]);
      return;
    }
    minuteur.current = setTimeout(async () => {
      const n = ++derniere.current;
      try {
        const r = await fetch(`/api/adresse?q=${encodeURIComponent(q)}`);
        const d = (await r.json()) as Suggestion[];
        if (n !== derniere.current) return; // une frappe plus récente a répondu
        setListe(d);
        setOuvert(d.length > 0);
        setActif(-1);
      } catch {
        setListe([]);
      }
    }, 220);
  };

  const remplir = (s: Suggestion) => {
    const input = champ.current;
    const form = input?.form;
    if (!input || !form) return;
    const poser = (el: Element | RadioNodeList | null, v: string) => {
      if (el instanceof HTMLInputElement) {
        el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    poser(input, s.rue);
    poser(form.elements.namedItem("zip"), s.cp);
    poser(form.elements.namedItem("city"), s.ville);
    setOuvert(false);
    setListe([]);
  };

  return (
    <label className="relative block sm:col-span-2">
      <span className="mb-1 flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium text-muted">Adresse</span>
        <span className="text-[11px] text-muted">Tapez le début, on complète</span>
      </span>
      <input
        ref={champ}
        name="address"
        type="text"
        required
        autoComplete="address-line1"
        placeholder="12 rue de la Paix"
        role="combobox"
        aria-expanded={ouvert}
        aria-controls="suggestions-adresse"
        aria-autocomplete="list"
        onChange={(e) => chercher(e.currentTarget.value)}
        onFocus={() => liste.length > 0 && setOuvert(true)}
        onBlur={() => setTimeout(() => setOuvert(false), 150)}
        onKeyDown={(e) => {
          if (!ouvert || liste.length === 0) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActif((a) => (a + 1) % liste.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActif((a) => (a <= 0 ? liste.length - 1 : a - 1));
          } else if (e.key === "Enter" && actif >= 0) {
            e.preventDefault();
            remplir(liste[actif]);
          } else if (e.key === "Escape") {
            setOuvert(false);
          }
        }}
        /* 16 px sur mobile : en dessous, iOS zoome au toucher du champ. */
        className="w-full rounded-xl border border-line bg-surface px-4 py-3 text-base outline-none transition focus:border-primary sm:text-sm"
      />
      {ouvert && (
        <ul
          id="suggestions-adresse"
          role="listbox"
          className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-xl border border-line bg-white shadow-[0_14px_40px_-16px_rgba(42,18,64,0.35)]"
        >
          {liste.map((s, i) => (
            <li
              key={s.label}
              role="option"
              aria-selected={i === actif}
              onMouseDown={(e) => {
                e.preventDefault();
                remplir(s);
              }}
              className={`cursor-pointer px-4 py-3 text-[0.92rem] ${i === actif ? "bg-halo" : "hover:bg-surface"}`}
            >
              <span className="font-medium text-ink">{s.rue}</span>
              <span className="text-muted">
                {" "}
                · {s.cp} {s.ville}
              </span>
            </li>
          ))}
        </ul>
      )}
    </label>
  );
}
