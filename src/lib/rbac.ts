/* Role-based access control — client-safe definitions */

export const ROLES = {
  super_admin: "Owner",
  ops_admin: "Manager",
  finance_admin: "Accountant",
  maintenance: "Machine operator",
} as const;
export type Role = keyof typeof ROLES;

export const PERMISSIONS = {
  "overview.view": { label: "See the Home page", group: "General" },
  "jobs.view": { label: "See orders", group: "Orders" },
  "jobs.manage": { label: "Print again, cancel and check orders", group: "Orders" },
  "payments.view": { label: "See money and refunds", group: "Money" },
  "refunds.manage": { label: "Return money to customers", group: "Money" },
  "pricing.view": { label: "See prices", group: "Money" },
  "pricing.manage": { label: "Change prices", group: "Money" },
  "analytics.view": { label: "See reports", group: "Money" },
  "reports.export": { label: "Download reports", group: "Money" },
  "printers.view": { label: "See printers", group: "Machine" },
  "printers.control": { label: "Stop, start and test printers, add paper", group: "Machine" },
  "printers.configure": { label: "Change printer settings", group: "Machine" },
  "kiosks.view": { label: "See kiosks", group: "Machine" },
  "kiosks.control": { label: "Repair mode and restart a kiosk", group: "Machine" },
  "kiosks.configure": { label: "Turn kiosks on or off and change their settings", group: "Machine" },
  "alerts.manage": { label: "Mark alerts as fixed", group: "Machine" },
  "inventory.view": { label: "See paper and ink", group: "Paper and ink" },
  "inventory.manage": { label: "Update paper and ink in store", group: "Paper and ink" },
  "customers.view": { label: "See customers", group: "Office" },
  "audit.view": { label: "See activity history", group: "Office" },
  "settings.view": { label: "See settings", group: "Office" },
  "settings.manage": { label: "Change settings", group: "Office" },
  "users.manage": { label: "Manage the team and what each person can do", group: "Office" },
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export const DEFAULT_ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  super_admin: ALL_PERMISSIONS,
  ops_admin: [
    "overview.view", "jobs.view", "jobs.manage", "payments.view", "pricing.view", "analytics.view",
    "printers.view", "printers.control", "printers.configure", "kiosks.view", "kiosks.control", "kiosks.configure",
    "alerts.manage", "inventory.view", "inventory.manage", "customers.view", "audit.view", "settings.view",
  ],
  finance_admin: [
    "overview.view", "jobs.view", "payments.view", "refunds.manage", "pricing.view", "pricing.manage",
    "analytics.view", "reports.export", "inventory.view", "customers.view", "audit.view", "settings.view",
  ],
  maintenance: [
    "overview.view", "jobs.view", "printers.view", "printers.control", "kiosks.view",
    "alerts.manage", "inventory.view", "inventory.manage",
  ],
};

export const can = (perms: readonly string[] | undefined, p: Permission) => !!perms && perms.includes(p);
