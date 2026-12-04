import { createHash } from "node:crypto";
import { CORE_CSS } from "./styles-core.ts";
import { PAGES_CSS } from "./styles-pages.ts";
import { AGENTS_CSS } from "./styles-agents.ts";

/**
 * Single shared stylesheet served at `/assets/admin.css?v=<hash>`.
 * Composed from modular token/core, page, and Agent workbench style sheets.
 */
export const ADMIN_CSS = [CORE_CSS, PAGES_CSS, AGENTS_CSS].filter(Boolean).join("\n");

export const ADMIN_CSS_HASH = createHash("sha256")
  .update(ADMIN_CSS)
  .digest("hex")
  .slice(0, 12);

export const ADMIN_CSS_HREF = `/assets/admin.css?v=${ADMIN_CSS_HASH}`;
