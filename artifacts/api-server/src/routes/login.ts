import { Router, type IRouter } from "express";
import {
  createSessionCookie,
  destroySession,
  hasValidApiKey,
} from "../middlewares/api-key";

const router: IRouter = Router();

function page(message?: string): string {
  const notice = message ? `<p style="color:#b42318">${message}</p>` : "";
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>InGravity — Connexion</title><style>body{font-family:system-ui,sans-serif;max-width:420px;margin:64px auto;padding:0 20px;color:#172033;background:#f5f7fb}section{padding:24px;border:1px solid #d9e1ed;border-radius:12px;background:#fff}input{width:100%;box-sizing:border-box;padding:10px;margin:12px 0;border:1px solid #c5cfdd;border-radius:7px;font-size:16px}button{border:0;border-radius:7px;padding:10px 14px;background:#3157c8;color:#fff;font-weight:700;cursor:pointer}</style></head><body><section><h1>Connexion</h1><p>Saisis la clé API pour approuver, bloquer ou modifier des règles depuis le tableau de bord.</p>${notice}<form method="post" action="/login"><input type="password" name="api_key" autocomplete="current-password" placeholder="Clé API" required><button type="submit">Se connecter</button></form><p><a href="/">Retour au tableau de bord</a></p></section></body></html>`;
}

router.get("/login", (_req, res): void => {
  res.status(200).set("Cache-Control", "no-store").type("html").send(page());
});

router.post("/login", (req, res): void => {
  const body: unknown = req.body;
  const candidate =
    typeof body === "object" && body !== null && typeof (body as Record<string, unknown>)["api_key"] === "string"
      ? ((body as Record<string, unknown>)["api_key"] as string).trim()
      : undefined;

  if (!hasValidApiKey(candidate)) {
    res.status(401).set("Cache-Control", "no-store").type("html").send(page("Clé API incorrecte."));
    return;
  }

  const secure = req.secure || req.header("X-Forwarded-Proto") === "https";
  res.setHeader("Set-Cookie", createSessionCookie(secure));
  res.redirect(303, "/");
});

router.post("/logout", (req, res): void => {
  res.setHeader("Set-Cookie", destroySession(req.header("Cookie")));
  res.redirect(303, "/");
});

export default router;
