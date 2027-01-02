import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

// `repository.ts` is being split by subject. A part that imports it back would tie everything together again.
it.each(["bets", "catalog", "demo-store", "game-suggestions", "google-accounts", "google-protection", "pipetz-pricing", "pipetz-wallet", "redemptions", "video-suggestions", "viewers"])("keeps %s independent from repository.ts", (part) => {
  const source = readFileSync(path.join(__dirname, `${part}.ts`), "utf8");
  expect(source).not.toMatch(/["'](@\/lib\/db|\.)\/repository["']/);
});
