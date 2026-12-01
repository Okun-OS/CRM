/** Reiter des Setters — gemeinsam für Server-Seite und Client-Ansicht. */
export const SETTER_TABS = [
  { key: "conversations", label: "Gespräche" },
  { key: "simulation", label: "Simulation & Training" },
  { key: "flows", label: "Abläufe & Automatisierung" },
  { key: "knowledge", label: "Wissen & Inhalte" },
  { key: "settings", label: "Einstellungen" },
] as const;
export type SetterTab = (typeof SETTER_TABS)[number]["key"];
