"use server";

import { revalidatePath } from "next/cache";
import { getSession } from "@/lib/auth/session";
import { relancerEmailsEnAttente } from "@/lib/emails";

/** Bouton « Renvoyer maintenant » de /admin/emails. */
export async function relancerMaintenant(): Promise<number> {
  const s = await getSession();
  if (s?.role !== "admin") throw new Error("Accès refusé.");
  const n = await relancerEmailsEnAttente(true);
  revalidatePath("/admin/emails");
  return n;
}

/** Bouton « Envoyer un e-mail de test » de /admin/emails. */
export async function envoyerTest(): Promise<void> {
  const s = await getSession();
  if (s?.role !== "admin") throw new Error("Accès refusé.");
  const { sendTestEmail } = await import("@/lib/emails");
  await sendTestEmail();
  revalidatePath("/admin/emails");
}
