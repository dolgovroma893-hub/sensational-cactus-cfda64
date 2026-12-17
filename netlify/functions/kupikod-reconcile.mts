import type { Config, Context } from "@netlify/functions";
import { reconcilePending } from "../lib/kupikod-fulfillment.ts";

export const config: Config = { schedule: "* * * * *" };

export default async function handler(_request: Request, context: Context) {
  if (context.deploy?.context !== "production") return;
  try {
    await reconcilePending("live", context.site?.url);
  } catch {
    console.warn("Kupikod scheduled reconciliation failed");
  }
}
