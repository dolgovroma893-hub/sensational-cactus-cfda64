// Edit prices here — the server is the source of truth for every order amount.
export const PACKAGES: { uc: number; priceUah: number }[] = [
  { uc: 60, priceUah: 45 },
  { uc: 325, priceUah: 219 },
  { uc: 660, priceUah: 429 },
  { uc: 1800, priceUah: 1099 },
  { uc: 3850, priceUah: 2199 },
  { uc: 8100, priceUah: 4399 },
];

export const SERVERS = ["Europe", "Asia", "North America", "South America", "Middle East", "KRJP"];

export const LANGS = ["ru", "uk", "en", "de"] as const;
export type Lang = (typeof LANGS)[number];

export const BOT_USERNAME = "ROMANUCSHOPbot";

export const STATUSES = ["new", "paid", "completed", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

export const orderNumber = (id: number) => String(1000 + id);
