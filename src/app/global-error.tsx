"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";

export default function GlobalError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    // Errors with a digest happened on the server and were already reported there.
    if (!error.digest) Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="pt-BR">
      <body style={{ minHeight: "100vh", margin: 0, display: "grid", placeItems: "center", padding: 24, boxSizing: "border-box", fontFamily: "system-ui, sans-serif", textAlign: "center", colorScheme: "light", background: "#fbf7ef", color: "#1c1917" }}>
        <title>Algo deu errado</title>
        <main>
          <h1>Algo deu errado</h1>
          <p>Espere um instante e tente de novo.</p>
          <button type="button" onClick={() => retry()} style={{ minHeight: 44, padding: "0 20px", font: "inherit", fontWeight: 700, cursor: "pointer", border: 0, borderRadius: 8, background: "#1c1917", color: "#fbf7ef" }}>Tentar de novo</button>
        </main>
      </body>
    </html>
  );
}
