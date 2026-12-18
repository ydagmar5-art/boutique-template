import RetourPaybyrd from "@/components/shop/RetourPaybyrd";

export const dynamic = "force-dynamic";

/** Retour de la banque après le 3-D Secure Paybyrd (cf. lib/payments/paybyrd.ts). */
export default async function Page({ searchParams }: { searchParams: Promise<{ ref?: string }> }) {
  const { ref } = await searchParams;
  return <RetourPaybyrd reference={ref ?? ""} />;
}
