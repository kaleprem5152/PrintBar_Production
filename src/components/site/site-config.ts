// Single place for public marketing facts. Edit here, not in components.

/**
 * SUPPORT CONTACT - PLACEHOLDER.
 * Fill these in before launch. While a value is null the landing page shows
 * "Support contact coming soon" instead of inventing one. Do not put a personal
 * number or address here without the owner's say-so.
 */
export const SUPPORT = {
  phone: null as string | null, // e.g. "+91 XXXXX XXXXX" (TODO: owner to supply)
  email: null as string | null, // e.g. "support@your-domain" (TODO: owner to supply)
  hours: null as string | null, // e.g. "10:00-18:00 on college days" (TODO)
};

/**
 * Privacy wording switch. Keep false until the cleanup worker (30-minute expiry of
 * unpaid uploads, deletion after printing) is deployed AND verified in production.
 * While false, the page says documents are "designed to be deleted".
 */
export const CLEANUP_WORKER_DEPLOYED = false;

export const KIOSK_SITE = {
  name: "SGU Kolhapur - Food court",
  detail: "Sanjay Ghodawat University, Atigre, Kolhapur",
  // Kiosk opening hours are not confirmed; leave null until the owner supplies them.
  hours: null as string | null,
};
