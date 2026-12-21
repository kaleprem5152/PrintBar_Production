// Single place for public marketing facts. Edit here, not in components.

/**
 * SUPPORT CONTACT shown in the landing page "Contact PrintBar" section.
 * Values are the ones the owner published on the page before (commit 77e815c).
 * Set a value to null to hide it; with both null the page says "Support contact coming soon".
 */
export const SUPPORT = {
  phone: "9642912613" as string | null,
  email: "kj1201577@gmail.com" as string | null,
  hours: null as string | null, // e.g. "10:00-18:00 on college days"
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
