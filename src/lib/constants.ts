/* Client-safe constants shared by API + UI */

export type Tone = "neutral" | "blue" | "green" | "amber" | "red" | "violet" | "slate";

export const TZ = "Asia/Kolkata";

export const JOB_STATUS: Record<string, { label: string; tone: Tone }> = {
  uploaded: { label: "Uploaded", tone: "slate" },
  awaiting_payment: { label: "Awaiting Payment", tone: "amber" },
  payment_successful: { label: "Payment Successful", tone: "blue" },
  queued: { label: "Queued", tone: "blue" },
  processing: { label: "Processing", tone: "violet" },
  printing: { label: "Printing", tone: "violet" },
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  partially_completed: { label: "Partially Completed", tone: "amber" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  refund_pending: { label: "Refund Pending", tone: "amber" },
  refunded: { label: "Refunded", tone: "slate" },
};
export const PENDING_JOB_STATUSES = ["uploaded", "awaiting_payment", "payment_successful", "queued", "processing", "printing"];
export const ACTIVE_PRINT_STATUSES = ["queued", "processing", "printing"];

export const PAYMENT_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Pending", tone: "amber" },
  success: { label: "Paid", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  refunded: { label: "Refunded", tone: "slate" },
  partially_refunded: { label: "Part-refunded", tone: "violet" },
};

export const REFUND_STATUS: Record<string, { label: string; tone: Tone }> = {
  requested: { label: "Requested", tone: "amber" },
  processing: { label: "Processing", tone: "blue" },
  success: { label: "Refunded", tone: "green" },
  failed: { label: "Failed", tone: "red" },
};

export type Severity = "critical" | "warning" | "info";
export const SEVERITY: Record<Severity, { label: string; tone: Tone; rank: number }> = {
  critical: { label: "Urgent", tone: "red", rank: 3 },
  warning: { label: "Needs attention", tone: "amber", rank: 2 },
  info: { label: "For your information", tone: "blue", rank: 1 },
};

export const ALERT_TYPES: Record<string, { label: string; severity: Severity; action: string }> = {
  paper_out: { label: "No paper", severity: "critical", action: "Put paper in the tray, then press Start on the printer if it asks. After that, press Add paper in PrintBar." },
  paper_low: { label: "Paper is low", severity: "warning", action: "Add paper to the tray soon. Check how many sheets you have in store and buy more if needed." },
  paper_jam: { label: "Paper is stuck", severity: "critical", action: "Open the front and back covers and pull the stuck paper out slowly. Close the covers and print a test page." },
  printer_disconnected: { label: "Printer is not connected", severity: "critical", action: "Check that the printer is switched on and its cable is pushed in. If it is on, restart printing from the Kiosks page." },
  toner_low: { label: "Black toner is low", severity: "warning", action: "Buy a new toner cartridge and change it in the next few days. Prints may look faded until then." },
  ink_low: { label: "Ink is low", severity: "warning", action: "Buy new ink. If the ink is very low, stop colour prints until you change it." },
  drum_warning: { label: "Printer drum is getting old", severity: "warning", action: "The drum will need changing soon. Call your printer technician, and write the change down as a repair." },
  printer_error: { label: "Printer has a problem", severity: "critical", action: "Switch the printer off, wait 10 seconds and switch it on again. If the problem stays, call your technician." },
  pi_offline: { label: "Kiosk computer is off", severity: "critical", action: "Check that the kiosk has power and internet. When it is back, restart printing from the Kiosks page." },
  kiosk_offline: { label: "Kiosk is not connected", severity: "critical", action: "Check the main power, the internet router and the mobile data. Someone may need to visit the kiosk." },
  power_warning: { label: "Power problem", severity: "warning", action: "Check the main power supply and the backup battery (UPS)." },
  network_issue: { label: "Internet is weak", severity: "warning", action: "Check the Wi-Fi signal and restart the router. If it keeps happening, use a network cable or a backup SIM." },
  thermal_warning: { label: "Kiosk is too hot, or the paper flap has a problem", severity: "warning", action: "Read the message above to see which one it is. Too hot: check that both fans are running and nothing blocks the air. If the cabinet stays at 45 °C or more, or the computer at 75 °C or more, switch the kiosk off and have it checked. Paper flap: remove any paper or object stuck in it and check the paper sensor." },
  info: { label: "Information", severity: "info", action: "You do not need to do anything." },
};

export const NOTIFICATION_TYPES: Record<string, string> = {
  printer_offline: "Printer not connected",
  paper_out: "No paper",
  low_consumable: "Paper or ink is low",
  print_failure: "Orders that did not print",
  payment_failure: "Payments that did not work",
  refund_update: "Money returned to customers",
  pi_offline: "Kiosk computer is off",
  kiosk_offline: "Kiosk not connected",
};

export const ALERT_TO_NOTIFICATION: Record<string, string> = {
  printer_disconnected: "printer_offline",
  paper_out: "paper_out",
  paper_low: "low_consumable",
  toner_low: "low_consumable",
  ink_low: "low_consumable",
  drum_warning: "low_consumable",
  paper_jam: "print_failure",
  printer_error: "print_failure",
  pi_offline: "pi_offline",
  kiosk_offline: "kiosk_offline",
  power_warning: "kiosk_offline",
  network_issue: "kiosk_offline",
};

export const INVENTORY_CATEGORIES: Record<string, string> = {
  paper: "Paper",
  toner: "Toner",
  ink: "Ink",
  drum: "Drum",
  parts: "Maintenance parts",
};

export const MAINTENANCE_TYPES: Record<string, string> = {
  paper_refill: "Paper refill",
  toner_replace: "Toner replaced",
  drum_replace: "Drum replaced",
  cleaning: "Cleaning",
  repair: "Repair",
  inspection: "Inspection",
};

export const DEFAULT_SETTINGS = {
  general: { businessName: "PrintBar", supportPhone: "", supportEmail: "", currency: "INR", timezone: TZ },
  upload: { maxFileMB: 25, maxPagesPerJob: 200, allowedTypes: ["pdf", "docx", "jpg", "png"] },
  processing: { jobTimeoutSec: 300, maxRetries: 2, autoFailover: true, defaultPaperCapacity: 250 },
  cleanup: { deleteDocumentsAfterMin: 30, purgeLogsAfterDays: 90 },
  network: { heartbeatIntervalSec: 30, staleAfterSec: 90 },
  finance: { monthlyFixedCostsPaise: 0, fixedCostsNote: "" },
};
export type SettingsGroup = keyof typeof DEFAULT_SETTINGS;
