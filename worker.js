// LeadNova / WishNova Cloudflare Worker API (D1 Storage)
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function makeShortId() {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS" && path.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Save a decorated card (text/theme/settings + optional compressed photo) to D1
    if (path === "/api/save-card" && request.method === "POST") {
      try {
        if (!env.DB) return jsonRes({ ok: false, error: "D1 binding DB missing" }, 500);
        const body = await request.json();
        const cardObj = body && typeof body.card === "object" ? body.card : null;
        if (!cardObj) return jsonRes({ ok: false, error: "Invalid card payload" }, 400);

        const cardJson = JSON.stringify(cardObj);
        if (cardJson.length > 50000) return jsonRes({ ok: false, error: "Card data too large" }, 413);

        let mediaData = typeof body.media_data === "string" && body.media_data.startsWith("data:image/")
          ? body.media_data
          : null;
        // Safety cap (~750 KB data URL) to keep D1 rows fast & compact
        if (mediaData && mediaData.length > 750000) mediaData = null;

        const mediaUrl = typeof body.media_url === "string" && body.media_url.startsWith("https://")
          ? body.media_url.slice(0, 500)
          : null;

        const id = makeShortId();
        const now = Date.now();
        await env.DB.prepare(
          "INSERT INTO cards (id, card_json, media_data, media_url, views, created_at) VALUES (?, ?, ?, ?, 0, ?)"
        ).bind(id, cardJson, mediaData, mediaUrl, now).run();

        const shareUrl = `${url.origin}/?card=${id}&view=1`;
        return jsonRes({ ok: true, id, url: shareUrl, hasMedia: !!(mediaData || mediaUrl) });
      } catch (err) {
        return jsonRes({ ok: false, error: err && err.message ? err.message : "Save failed" }, 500);
      }
    }

    // Load a saved card by ID from D1 and increment views
    const cardMatch = path.match(/^\/api\/card\/([a-zA-Z0-9_-]{4,24})$/);
    if (cardMatch && request.method === "GET") {
      try {
        if (!env.DB) return jsonRes({ ok: false, error: "D1 binding DB missing" }, 500);
        const id = cardMatch[1];
        const row = await env.DB.prepare(
          "SELECT id, card_json, media_data, media_url, views, created_at FROM cards WHERE id = ?"
        ).bind(id).first();
        if (!row) return jsonRes({ ok: false, error: "Card not found" }, 404);

        try {
          await env.DB.prepare("UPDATE cards SET views = views + 1 WHERE id = ?").bind(id).run();
        } catch (_) {}

        let card = {};
        try { card = JSON.parse(row.card_json); } catch (_) {}
        return jsonRes({
          ok: true,
          id: row.id,
          card,
          media_data: row.media_data || null,
          media_url: row.media_url || null,
          views: (Number(row.views) || 0) + 1,
          created_at: row.created_at,
        });
      } catch (err) {
        return jsonRes({ ok: false, error: err && err.message ? err.message : "Fetch failed" }, 500);
      }
    }

    // Everything else: serve static site (index.html)
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
