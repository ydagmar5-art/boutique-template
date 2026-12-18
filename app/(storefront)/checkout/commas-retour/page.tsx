import RetourCommas from "@/components/shop/RetourCommas";

export const dynamic = "force-dynamic";

/** Attente de la confirmation d'un paiement Commas (cf. lib/payments/commas.ts). */
export default async function Page({ searchParams }: { searchParams: Promise<{ ref?: string }> }) {
  const { ref } = await searchParams;
  return <RetourCommas reference={ref ?? ""} />;
}
