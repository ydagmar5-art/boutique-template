import "server-only";
import nodemailer, { type Transporter } from "nodemailer";
import { brand } from "@/config/brand.config";
import { formatPrice } from "@/lib/products";
import type { Order, OrderItem } from "@/lib/db/seed";
import { lienSuiviClient } from "@/lib/carriers";
import { SOURCE_LABEL, type SourceVente } from "@/lib/attribution";

/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║  E-MAILS TRANSACTIONNELS — direction « Galerie »                 ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Même registre que le site : blanc franc, angles droits, filets fins,
 * petites capitales espacées, une seule couleur d'accent (le noir).
 *
 * ⚠️ AUCUN ÉMOJI. Ni dans les objets, ni dans les corps. C'est une consigne
 * du gérant : un émoji dans un objet d'e-mail de maison de maroquinerie
 * fait « envoyé par un robot », et plusieurs filtres l'utilisent comme
 * signal promotionnel.
 *
 * ⚠️ HTML de courriel, pas de page web : tableaux, styles EN LIGNE, aucune
 * `flex`/`grid`, aucune police distante. Outlook rend encore via Word — une
 * feuille de style externe ou une variable CSS y disparaît sans bruit.
 */

/**
 * ── ENVOI PAR SMTP HOSTINGER ──
 *
 * La boîte de la boutique est créée chez Hostinger (`hostinger mail
 * mailboxes create-mailbox`), et le serveur sortant est celui de l'hébergeur.
 * Aucun service tiers, aucune clé d'API : les identifiants sont ceux de la
 * boîte elle-même.
 *
 * ⚠️ SPF, DKIM et DMARC sont posés automatiquement quand la ZONE DNS DU
 * DOMAINE est chez Hostinger. Si le domaine est resté chez un autre bureau
 * d'enregistrement, ces trois enregistrements sont à recopier à la main —
 * sans eux, les confirmations de commande partent en indésirables, et c'est
 * la panne la plus coûteuse et la moins visible de toute la boutique.
 *
 * ⚠️ L'ADRESSE D'EXPÉDITION DOIT ÊTRE CELLE DE LA BOÎTE AUTHENTIFIÉE. Un
 * `EMAIL_FROM` qui ne correspond pas à `SMTP_USER` est refusé par le serveur
 * (« sender address rejected ») — pas mis en indésirable : refusé.
 */
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASSWORD = process.env.SMTP_PASSWORD;
const FROM =
  process.env.EMAIL_FROM || (SMTP_USER ? `${brand.name} <${SMTP_USER}>` : "");
const REPLY_TO = brand.contact.email;
const MERCHANT = process.env.MERCHANT_EMAIL || brand.contact.email;
const SITE = process.env.NEXT_PUBLIC_SITE_URL || "";

/**
 * Version TEXTE tirée du HTML.
 *
 * ⚠️ Le 13/12/2026 (Le Litier Occitan), Proton a REFUSÉ la confirmation de la 1re commande
 * (« 554 5.7.1 rejected by rspamd filter ») alors qu'un e-mail texte du même
 * expéditeur passait : un e-mail HTML seul, sans version texte, sur un domaine
 * neuf, est jugé suspect. Le client n'a rien reçu et rien ne l'a signalé.
 * Chaque e-mail part donc en deux versions (multipart/alternative).
 */
function htmlVersTexte(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<div style="display:none[^>]*>[\s\S]*?<\/div>/i, "")
    .replace(/<a [^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, url, txt) => {
      const t = txt.replace(/<[^>]+>/g, "").trim();
      return t && t !== url ? `${t} (${url})` : url;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/*
  ╔══════════════════════════════════════════════════════════════════╗
  ║  ENVOI FIABLE — un e-mail de commande ne doit JAMAIS se perdre    ║
  ╚══════════════════════════════════════════════════════════════════╝

  Incident réel (décembre 2026, première boutique en production) : la confirmation de la cliente est partie
  en « Connection timeout » après deux minutes d'attente, sans nouvel essai.
  Une cliente débitée sans confirmation, c'est une contestation bancaire.

  1. Une connexion NEUVE par e-mail (plus de `pool`) : l'hébergement met
     l'application en veille après 5 min sans visite, et une connexion SMTP
     gardée ouverte est alors morte au réveil.
  2. Délais courts (10 s) et TROIS tentatives : 465 (TLS), puis 587
     (STARTTLS), puis 465 de nouveau.
  3. Toujours en échec : l'e-mail est mis de côté (`emails_en_attente`) et
     renvoyé automatiquement à chaque visite (au plus toutes les 2 min),
     pendant 48 h. Le gérant le voit dans /admin/emails et peut le renvoyer.
  4. Chaque envoi est inscrit au journal (`emails_journal`) : l'équivalent
     de l'historique de Resend.
*/
const CLE_JOURNAL = "emails_journal";
const CLE_ATTENTE = "emails_en_attente";

export interface EmailJournal {
  id: string;
  at: string;
  to: string;
  subject: string;
  statut: "envoyé" | "en attente" | "échec";
  tentatives: number;
  erreur?: string;
}
interface EmailEnAttente {
  id: string;
  premier: string;
  dernier: string;
  essais: number;
  to: string;
  subject: string;
  html: string;
}

function creerTransport(port: number): Transporter | null {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASSWORD) return null;
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    /* 465 = TLS implicite (le port recommandé par Hostinger), 587 = STARTTLS. */
    secure: port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Trois essais, deux ports. Renvoie l'erreur du dernier essai. */
async function envoyerAvecReprises(m: { to: string; subject: string; html: string }) {
  const ports = [SMTP_PORT, SMTP_PORT === 465 ? 587 : 465, SMTP_PORT];
  let derniere = "";
  for (let i = 0; i < ports.length; i++) {
    const t = creerTransport(ports[i]);
    if (!t) return { ok: false, skipped: true, tentatives: 0, erreur: "SMTP non configuré" };
    try {
      await t.sendMail({
        from: FROM,
        to: m.to,
        replyTo: REPLY_TO,
        subject: m.subject,
        html: m.html,
        text: htmlVersTexte(m.html),
      });
      t.close();
      return { ok: true, tentatives: i + 1 };
    } catch (e) {
      t.close();
      derniere = e instanceof Error ? e.message : String(e);
      console.error(`[email] essai ${i + 1}/${ports.length} (port ${ports[i]}) :`, derniere, "—", m.subject);
      /* Refus DÉFINITIF du destinataire (5xx : adresse inexistante, domaine
         invalide…) : réessayer ne servirait à rien. Les pannes (délais,
         connexion, 4xx) restent réessayées. */
      const code = (e as { responseCode?: number }).responseCode;
      if (typeof code === "number" && code >= 500 && code < 600 && code !== 535) {
        return { ok: false, tentatives: i + 1, erreur: derniere, definitif: true };
      }
      if (i < ports.length - 1) await pause(i === 0 ? 2_000 : 5_000);
    }
  }
  return { ok: false, tentatives: ports.length, erreur: derniere, definitif: false };
}

async function journaliser(entree: EmailJournal) {
  try {
    const { read, write } = await import("@/lib/db/store");
    const j = await read<EmailJournal[]>(CLE_JOURNAL, []);
    const i = j.findIndex((e) => e.id === entree.id);
    if (i >= 0) j[i] = entree;
    else j.unshift(entree);
    await write(CLE_JOURNAL, j.slice(0, 1000));
  } catch (e) {
    console.error("[email] journal :", e);
  }
}

/** Envoi par SMTP, avec reprises, journal et file d'attente. Ne lève jamais. */
async function sendEmail(opts: { to: string; subject: string; html: string }) {
  if (!opts.to) return { ok: false, skipped: true };
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const at = new Date().toISOString();
  const r = await envoyerAvecReprises(opts);
  if (r.skipped) {
    console.warn("[email] SMTP non configuré — non envoyé :", opts.subject);
    return { ok: false, skipped: true };
  }
  if (r.ok) {
    await journaliser({ id, at, to: opts.to, subject: opts.subject, statut: "envoyé", tentatives: r.tentatives });
    return { ok: true };
  }
  if (r.definitif) {
    await journaliser({
      id, at, to: opts.to, subject: opts.subject, statut: "échec", tentatives: r.tentatives,
      erreur: `Adresse refusée par le serveur du destinataire : ${r.erreur}`,
    });
    return { ok: false };
  }
  /* Mis de côté : renvoyé par `relancerEmailsEnAttente`. */
  try {
    const { read, write } = await import("@/lib/db/store");
    const file = await read<EmailEnAttente[]>(CLE_ATTENTE, []);
    file.push({ id, premier: at, dernier: at, essais: r.tentatives, ...opts });
    await write(CLE_ATTENTE, file.slice(-200));
  } catch (e) {
    console.error("[email] mise en attente impossible :", e);
  }
  await journaliser({
    id, at, to: opts.to, subject: opts.subject, statut: "en attente", tentatives: r.tentatives, erreur: r.erreur,
  });
  return { ok: false };
}

/**
 * Renvoie les e-mails restés en échec. Appelée à chaque visite (au plus
 * toutes les 2 min) et depuis /admin/emails. Abandon après 48 h : l'e-mail
 * passe « échec » au journal, à renvoyer à la main.
 */
export async function relancerEmailsEnAttente(force = false): Promise<number> {
  const { read, write } = await import("@/lib/db/store");
  if (!force) {
    const dernier = await read<{ at?: number }>("emails_relance_at", {});
    if (dernier.at && Date.now() - dernier.at < 120_000) return 0;
    await write("emails_relance_at", { at: Date.now() });
  }
  const file = await read<EmailEnAttente[]>(CLE_ATTENTE, []);
  if (!file.length) return 0;
  const reste: EmailEnAttente[] = [];
  let envoyes = 0;
  for (const m of file) {
    const r = await envoyerAvecReprises(m);
    const essais = m.essais + r.tentatives;
    if (r.ok) {
      envoyes++;
      await journaliser({ id: m.id, at: m.premier, to: m.to, subject: m.subject, statut: "envoyé", tentatives: essais });
    } else if (r.definitif || Date.now() - Date.parse(m.premier) > 48 * 3600_000) {
      await journaliser({
        id: m.id, at: m.premier, to: m.to, subject: m.subject, statut: "échec", tentatives: essais, erreur: r.erreur,
      });
    } else {
      reste.push({ ...m, essais, dernier: new Date().toISOString() });
      await journaliser({
        id: m.id, at: m.premier, to: m.to, subject: m.subject, statut: "en attente", tentatives: essais, erreur: r.erreur,
      });
    }
  }
  /* Relire avant d'écrire : un e-mail a pu être mis en attente pendant la boucle. */
  const neufs = (await read<EmailEnAttente[]>(CLE_ATTENTE, [])).filter((m) => !file.some((f) => f.id === m.id));
  await write(CLE_ATTENTE, [...reste, ...neufs]);
  return envoyes;
}

/** Journal des envois, pour /admin/emails. */
export async function lireJournalEmails(): Promise<EmailJournal[]> {
  const { read } = await import("@/lib/db/store");
  return read<EmailJournal[]>(CLE_JOURNAL, []);
}

const money = (c: number) => formatPrice(c, brand.currency, brand.locale);

/* ─────────────── Palette e-mail, alignée sur brand.colors ─────────────── */

const C = {
  page: "#F4F3F1", // fond hors carte, légèrement plus soutenu que le blanc
  surface: brand.colors.surface,
  bg: brand.colors.bg,
  ink: brand.colors.ink,
  muted: brand.colors.muted,
  line: brand.colors.border,
};

const SANS =
  "'Jost','Futura','Avenir Next',Helvetica,Arial,sans-serif";

/* ─────────────── Briques ─────────────── */

function itemsRows(items: OrderItem[]): string {
  return items
    .map(
      (it) => `
      <tr>
        <td style="padding:16px 0;border-bottom:1px solid ${C.line};">
          <div style="font-family:${SANS};font-size:12px;letter-spacing:2.4px;text-transform:uppercase;color:${C.ink};">${it.name}</div>
          <div style="font-family:${SANS};font-size:13px;color:${C.muted};margin-top:6px;">${it.variantLabel}${it.qty > 1 ? ` &middot; Quantité ${it.qty}` : ""}</div>
        </td>
        <td style="padding:16px 0;border-bottom:1px solid ${C.line};text-align:right;font-family:${SANS};font-size:14px;color:${C.ink};white-space:nowrap;vertical-align:top;">${money(it.unitPrice * it.qty)}</td>
      </tr>`,
    )
    .join("");
}

function orderCard(order: Order): string {
  if (!order.items.length) return "";
  const remise =
    order.subtotal && order.subtotal > order.total
      ? `
      <tr>
        <td style="padding:14px 0 0;font-family:${SANS};font-size:13px;color:${C.muted};">Sous-total</td>
        <td style="padding:14px 0 0;text-align:right;font-family:${SANS};font-size:13px;color:${C.muted};">${money(order.subtotal)}</td>
      </tr>
      ${(order.discounts ?? [])
        .map(
          (d) => `<tr>
        <td style="padding:6px 0 0;font-family:${SANS};font-size:13px;color:${C.muted};">${d.label}</td>
        <td style="padding:6px 0 0;text-align:right;font-family:${SANS};font-size:13px;color:${C.muted};">&minus;${money(d.amount)}</td>
      </tr>`,
        )
        .join("")}`
      : "";

  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:30px 0 0;border-top:1px solid ${C.ink};">
    <tr><td style="padding:18px 0 4px;font-family:${SANS};font-size:10px;letter-spacing:2.6px;text-transform:uppercase;color:${C.muted};">
      Commande ${order.id}
    </td></tr>
    <tr><td>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${itemsRows(order.items)}</table>
    </td></tr>
    <tr><td style="padding:0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        ${remise}
        <tr>
          <td style="padding:18px 0 0;font-family:${SANS};font-size:10px;letter-spacing:2.6px;text-transform:uppercase;color:${C.ink};">Total</td>
          <td style="padding:18px 0 0;text-align:right;font-family:${SANS};font-size:20px;font-weight:300;color:${C.ink};">${money(order.total)}</td>
        </tr>
      </table>
    </td></tr>
  </table>`;
}

/** Encart « numéro de suivi » — vide si la commande n'en a pas. */
function trackingCard(order: Order): string {
  if (!order.tracking?.number) return "";
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 0;border:1px solid ${C.line};">
    <tr><td style="padding:20px 22px;">
      <div style="font-family:${SANS};font-size:10px;letter-spacing:2.6px;text-transform:uppercase;color:${C.muted};">
        Numéro de suivi
      </div>
      <div style="font-family:'Courier New',monospace;font-size:19px;color:${C.ink};margin-top:8px;letter-spacing:1.5px;">
        ${order.tracking.number}
      </div>
      <div style="font-family:${SANS};font-size:12px;line-height:1.6;color:${C.muted};margin-top:12px;">
        Copiez ce numéro, puis collez-le sur Postal Ninja pour suivre votre colis étape par étape.
      </div>
    </td></tr>
  </table>`;
}

/**
 * Le mot sur le délai, dans l'e-mail d'expédition.
 *
 * ⚠️ CES DEUX AFFIRMATIONS SONT VRAIES — le gérant l'a confirmé le 5 août
 * 2026 : chaque article est examiné avant départ, et les envois sont
 * réellement groupés. Ne jamais transformer ce bloc en argument de façade :
 * une justification écologique inventée pour couvrir un délai qui vient
 * d'ailleurs est du greenwashing, devenu motif de contrôle prioritaire de la
 * DGCCRF. Si l'un des deux gestes cesse, cette section se retire.
 *
 * ⚠️ DÉLAI : 3 à 5 jours ouvrés (consigne du gérant, 18/09/2026), le même
 * que dans l'e-mail de confirmation, sur le site et dans le flux Merchant
 * Center. L'ancien « sept à dix jours » contredisait tous les autres.
 */
function deliveryNote(): string {
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:32px 0 0;border-top:1px solid ${C.line};">
    <tr><td style="padding:24px 0 0;">
      <div style="font-family:${SANS};font-size:10px;letter-spacing:2.6px;text-transform:uppercase;color:${C.muted};">
        Livraison
      </div>
      <p style="font-family:${SANS};font-size:14px;line-height:1.8;color:${C.muted};margin:14px 0 0;">
        Votre commande part en livraison suivie. Le numéro de suivi vous est
        envoyé par e-mail dès l'expédition.
      </p>
      <p style="font-family:${SANS};font-size:14px;line-height:1.8;color:${C.ink};margin:14px 0 0;">
        Comptez 3 à 5 jours ouvrés pour la recevoir.
      </p>
    </td></tr>
  </table>`;
}

/** Bouton rectangulaire noir — pas d'angles arrondis, comme sur le site. */
function button(label: string, url: string): string {
  if (!url) return "";
  return `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:32px 0 6px;"><tr>
    <td style="background:${C.ink};">
      <a href="${url}" style="display:inline-block;padding:16px 38px;font-family:${SANS};font-size:11px;letter-spacing:3.2px;text-transform:uppercase;color:${C.bg};text-decoration:none;">${label}</a>
    </td>
  </tr></table>`;
}

/** Nom de la marque en texte espacé : un SVG en e-mail ne passe pas partout,
 *  le texte, lui, passe.
 *  ⚠️ JAMAIS DE VILLE SOUS LE NOM (« PARIS » venait du modèle Maison Romy et
 *  a survécu sur Casa Pilates) : la marque s'appelle `brand.name`, rien de plus. */
function wordmark(): string {
  return `
  <div style="font-family:${SANS};font-size:15px;letter-spacing:6px;color:${C.ink};">${brand.name}</div>`;
}

/**
 * Gabarit commun.
 *
 * ⚠️ Le pied porte l'identité COMPLÈTE de l'exploitant (raison sociale,
 * numéro d'immatriculation, siège) : l'article 6 de la LCEN l'exige pour
 * toute communication commerciale, et les prestataires de paiement examinent
 * les e-mails transactionnels au même titre que le site.
 *
 * ⚠️ Pas de commentaire JSX dans les littéraux ci-dessous : ce sont des
 * chaînes, un `{/* … *\/}` y sortirait tel quel dans l'e-mail du client.
 */
function shell(opts: {
  preheader: string;
  badge: string;
  heading: string;
  intro: string;
  body?: string;
  cta?: { label: string; url: string };
}): string {
  return `
<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${C.page};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${opts.preheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};padding:36px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${C.surface};border:1px solid ${C.line};">
        <tr><td style="padding:34px 40px 0;" align="center">${wordmark()}</td></tr>

        <tr><td style="padding:34px 40px 0;">
          <div style="font-family:${SANS};font-size:10px;letter-spacing:3px;text-transform:uppercase;color:${C.muted};">${opts.badge}</div>
          <h1 style="font-family:${SANS};font-size:27px;line-height:1.22;font-weight:300;color:${C.ink};margin:18px 0 0;">${opts.heading}</h1>
          <p style="font-family:${SANS};font-size:15px;line-height:1.75;color:${C.muted};margin:18px 0 0;">${opts.intro}</p>
          ${opts.body ?? ""}
          ${opts.cta ? button(opts.cta.label, opts.cta.url) : ""}
        </td></tr>

        <tr><td style="padding:34px 40px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${C.line};">
            <tr>
              <td style="padding:16px 0 0;font-family:${SANS};font-size:11px;line-height:1.6;color:${C.muted};" width="34%">Livraison offerte</td>
              <td style="padding:16px 0 0;font-family:${SANS};font-size:11px;line-height:1.6;color:${C.muted};text-align:center;" width="33%">Paiement sécurisé</td>
              <td style="padding:16px 0 0;font-family:${SANS};font-size:11px;line-height:1.6;color:${C.muted};text-align:right;" width="33%">Retour sous 14 jours</td>
            </tr>
          </table>
        </td></tr>

        <tr><td style="padding:26px 40px 32px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${C.line};">
            <tr><td style="padding:18px 0 0;font-family:${SANS};font-size:11px;line-height:1.75;color:${C.muted};">
              ${brand.legal.operator} &middot; ${brand.legal.registry.split(",")[0]} n° ${brand.legal.registrationNumber}<br>
              ${brand.legal.address}<br>
              <a href="mailto:${brand.contact.email}" style="color:${C.ink};text-decoration:none;">${brand.contact.email}</a>
              ${SITE ? ` &middot; <a href="${SITE}/livraison" style="color:${C.ink};text-decoration:none;">Livraison</a> &middot; <a href="${SITE}/remboursement" style="color:${C.ink};text-decoration:none;">Retours</a>` : ""}
            </td></tr>
          </table>
        </td></tr>
      </table>
      <p style="font-family:${SANS};font-size:10px;letter-spacing:1.5px;color:${C.muted};margin:18px 0 0;">
        &copy; ${new Date().getFullYear()} ${brand.name}
      </p>
    </td></tr>
  </table>
</body></html>`;
}

/* ─────────────── Événements client ─────────────── */

export async function sendOrderConfirmation(order: Order) {
  const first = order.customer.split(" ")[0] || "";
  await sendEmail({
    to: order.email,
    subject: `Votre commande ${order.id} est confirmée`,
    html: shell({
      preheader: `Nous préparons votre commande ${order.id}.`,
      badge: "Commande confirmée",
      heading: first ? `Merci ${first}.` : "Merci.",
      // ⚠️ On annonce ICI le délai d'EXPÉDITION (48 h), pas celui de
      // livraison : le détail du délai (3 à 5 jours ouvrés) appartient à l'e-mail
      // d'expédition, où il est expliqué. Charger la confirmation d'un délai
      // long refroidit une cliente qui vient de payer.
      intro:
        "Votre paiement a été accepté. Votre commande est en préparation : vous recevrez son numéro de suivi dès son départ.",
      body: orderCard(order),
      cta: SITE ? { label: "Suivre ma commande", url: `${SITE}/order/${order.id}` } : undefined,
    }),
  });
}

export async function sendPaymentRefused(email: string, name: string, orderId?: string) {
  if (!email) return;
  await sendEmail({
    to: email,
    subject: "Votre paiement n'a pas abouti",
    html: shell({
      preheader: "Aucun montant n'a été débité.",
      badge: "Paiement non abouti",
      heading: name ? `Bonjour ${name},` : "Bonjour,",
      intro: `Votre paiement n'a pas pu être validé et <strong style="color:${C.ink};font-weight:400;">aucun montant n'a été débité</strong>${orderId ? ` (réf. ${orderId})` : ""}. Il s'agit le plus souvent d'un simple refus de la banque. Votre panier vous attend.`,
      cta: SITE ? { label: "Reprendre ma commande", url: `${SITE}/checkout` } : undefined,
    }),
  });
}

/**
 * Commande TRAITÉE — étape intermédiaire entre le paiement et l'expédition.
 *
 * Elle comble le silence le plus coûteux du parcours : entre « payé » et
 * « expédié », le client n'a aucune nouvelle et écrit au service client pour
 * demander où en est sa commande. Cet e-mail répond avant qu'il ne pose la
 * question, et annonce explicitement le suivant.
 *
 * ⚠️ AUCUN NUMÉRO DE SUIVI ICI : le colis n'est pas encore remis au
 * transporteur. Annoncer un suivi qui ne répond pas encore génère plus
 * d'inquiétude que pas de suivi du tout.
 */
export async function sendOrderProcessing(order: Order) {
  const first = order.customer.split(" ")[0] || "";
  return sendEmail({
    to: order.email,
    subject: `Votre commande ${order.id} est prête à partir`,
    html: shell({
      preheader: `Votre colis est préparé. Le suivi arrive à l'expédition.`,
      badge: "Commande traitée",
      heading: first ? `C'est prêt, ${first}.` : "C'est prêt.",
      intro:
        "Votre commande a été préparée et contrôlée : elle attend maintenant son passage au transporteur. Vous recevrez un second message avec le numéro de suivi dès qu'elle sera remise, pour la suivre jusqu'à votre porte.",
      body: orderCard(order),
      cta: SITE ? { label: "Voir ma commande", url: `${SITE}/order/${order.id}` } : undefined,
    }),
  });
}

export async function sendOrderShipped(order: Order) {
  // Postal Ninja, quel que soit le transporteur (cf. `lienSuiviClient`).
  const track = order.tracking ? lienSuiviClient(order.tracking) : "";
  return sendEmail({
    to: order.email,
    subject: `Votre commande ${order.id} est en route`,
    html: shell({
      preheader: order.tracking?.number
        ? `Numéro de suivi : ${order.tracking.number}`
        : "Votre commande a été expédiée.",
      badge: "Expédiée",
      heading: "Votre commande est partie.",
      intro: order.tracking?.number
        ? "Elle vient d'être expédiée. Voici le numéro qui vous permettra de la suivre jusqu'à votre porte."
        : "Elle vient d'être expédiée et arrive bientôt chez vous.",
      body: trackingCard(order) + deliveryNote() + orderCard(order),
      // Le suivi transporteur prime sur le lien commande quand il existe.
      cta: track
        ? { label: "Suivre sur Postal Ninja", url: track }
        : SITE
          ? { label: "Voir ma commande", url: `${SITE}/order/${order.id}` }
          : undefined,
    }),
  });
}

export async function sendOrderCancelled(order: Order) {
  await sendEmail({
    to: order.email,
    subject: `Votre commande ${order.id} a été annulée`,
    html: shell({
      preheader: "Votre commande a été annulée.",
      badge: "Annulée",
      heading: "Votre commande a été annulée.",
      intro:
        "Si un paiement avait été effectué, il vous sera intégralement remboursé sous quelques jours ouvrés. Pour toute question, il suffit de répondre à cet e-mail.",
      body: orderCard(order),
    }),
  });
}

export async function sendOrderRefunded(order: Order) {
  await sendEmail({
    to: order.email,
    subject: `Remboursement de votre commande ${order.id}`,
    html: shell({
      preheader: "Votre remboursement est en cours.",
      badge: "Remboursée",
      heading: "Votre remboursement est en cours.",
      intro:
        "Le montant réapparaîtra sur votre moyen de paiement sous quelques jours ouvrés, selon votre banque.",
      body: orderCard(order),
    }),
  });
}

/* ─────────────── Bienvenue newsletter ─────────────── */

/**
 * ⚠️ Le code promo est écrit ici mais VALIDÉ côté serveur par le moteur
 * d'offres (`lib/promotions.ts`). Modifier ce texte ne crée aucun droit :
 * si le code est désactivé dans le back-office, il sera refusé au paiement.
 */
export async function sendNewsletterWelcome(email: string, code: string, percent: number) {
  return sendEmail({
    to: email,
    subject: `Bienvenue chez ${brand.name}`,
    html: shell({
      preheader: `Votre code de bienvenue : ${code}`,
      badge: "Bienvenue",
      heading: "Merci de nous suivre.",
      intro:
        "Vous serez prévenu en premier de nos nouveautés et de nos offres. En attendant, voici votre code de bienvenue.",
      body: `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:32px 0 0;border:1px solid ${C.ink};">
        <tr><td style="padding:30px 22px;" align="center">
          <div style="font-family:${SANS};font-size:10px;letter-spacing:3px;text-transform:uppercase;color:${C.muted};">Votre code de bienvenue</div>
          <div style="font-family:${SANS};font-size:30px;letter-spacing:9px;font-weight:300;color:${C.ink};margin-top:14px;">${code}</div>
          <div style="font-family:${SANS};font-size:13px;color:${C.muted};margin-top:14px;line-height:1.7;">
            ${percent}&nbsp;% sur votre première commande.<br>
            Cumulable avec les offres en cours, valable une fois.
          </div>
        </td></tr>
      </table>`,
      cta: SITE ? { label: "Découvrir la collection", url: `${SITE}/products` } : undefined,
    }),
  });
}

/* ─────────────── Notification gérant ─────────────── */

export async function sendMerchantNewOrder(order: Order) {
  const lignes = order.items
    .map(
      (it) =>
        `${it.name} &middot; ${it.variantLabel}${it.qty > 1 ? ` &times;${it.qty}` : ""} — ${money(it.unitPrice * it.qty)}`,
    )
    .join("<br>");

  await sendEmail({
    to: MERCHANT,
    subject: `Nouvelle vente ${order.id} — ${money(order.total)}`,
    html: shell({
      preheader: `${order.customer} &middot; ${money(order.total)}`,
      badge: "Nouvelle vente",
      heading: `${money(order.total)}`,
      intro: `${lignes}<br><br><strong style="color:${C.ink};font-weight:400;">${order.customer}</strong><br>${order.email}<br>${order.phone ? `${order.phone}<br>` : ""}${order.address || "Adresse non renseignée"}<br><br>Origine : ${SOURCE_LABEL[(order.source ?? "direct") as SourceVente] ?? order.source}<br>Réglé via ${order.psp}`,
      body: orderCard(order),
      cta: SITE ? { label: "Ouvrir le back-office", url: `${SITE}/admin/orders/${order.id}` } : undefined,
    }),
  });
}

/** E-mail d'essai vers la boîte de la boutique (bouton de /admin/emails). */
export async function sendTestEmail() {
  return sendEmail({
    to: MERCHANT,
    subject: `Test d'envoi — ${brand.name}`,
    html: `<p style="font-family:sans-serif">Les e-mails de ${brand.name} partent correctement (${new Date().toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}).</p>`,
  });
}
