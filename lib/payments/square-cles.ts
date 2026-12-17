/**
 * Clés Square selon le mode. Production et sandbox sont rangées SÉPARÉMENT
 * (`applicationId` / `sandboxApplicationId`…) : basculer en sandbox pour un
 * essai n'efface jamais les clés de production.
 */
export const SQUARE_VERSION = "2024-12-18";

export function clesSquare(mode: string | undefined, c: Record<string, string | undefined> = {}) {
  const live = mode === "live";
  return {
    live,
    applicationId: (live ? c.applicationId : c.sandboxApplicationId) ?? "",
    locationId: (live ? c.locationId : c.sandboxLocationId) ?? "",
    accessToken: (live ? c.accessToken : c.sandboxAccessToken) ?? "",
    webhookKeyField: live ? "webhookSignatureKey" : "sandboxWebhookSignatureKey",
    webhookUrlField: live ? "webhookUrl" : "sandboxWebhookUrl",
    api: live ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com",
  };
}
