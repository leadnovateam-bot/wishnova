// LeadNova / WishNova Cloudflare Worker API (D1 Storage + WhatsApp OG Poster Tags)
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

function escAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makePosterUrl(mediaUrl, mediaType) {
  if (!mediaUrl || !mediaUrl.startsWith("https://")) return "";
  if (mediaUrl.includes("res.cloudinary.com/") && (mediaType === "video" || mediaUrl.includes("/video/upload/"))) {
    return mediaUrl
      .replace("/video/upload/", "/video/upload/so_0,w_720,q_auto,f_jpg/")
      .replace(/\.(mp4|mov|webm|mkv|avi|m4v)(\?.*)?$/i, ".jpg");
  }
  if (mediaUrl.includes("res.cloudinary.com/") && mediaUrl.includes("/image/upload/")) {
    return mediaUrl.replace("/image/upload/", "/image/upload/w_720,q_auto,f_jpg/");
  }
  return mediaUrl;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS" && path.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Save decorated card to D1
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

    // Load saved card by ID from D1 and increment views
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

    // Inject WhatsApp / social OG poster meta tags when opening /?card=<ID>
    if (path === "/" && request.method === "GET") {
      const cardId = (url.searchParams.get("card") || "").trim();
      const assetRes = env.ASSETS ? await env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
      if (!cardId || !/^[a-zA-Z0-9_-]{4,24}$/.test(cardId) || !env.DB) return assetRes;

      try {
        const row = await env.DB.prepare(
          "SELECT id, card_json, media_url FROM cards WHERE id = ?"
        ).bind(cardId).first();
        if (!row) return assetRes;

        let card = {};
        try { card = JSON.parse(row.card_json); } catch (_) {}
        const toName = (card.to || "").trim();
        const fromName = (card.from || "").trim();
        const msg = (card.msg || "A special greeting card is waiting for you!").trim();
        const ogTitle = fromName || toName
          ? `From ${fromName || "Someone"} → To ${toName || "You"}`
          : "Special Greeting Card — LeadNova";
        const ogImage = makePosterUrl(row.media_url, card.mediaType);

        let metaHtml = `
<meta property="og:type" content="website">
` +
          `<meta property="og:site_name" content="LeadNova Studio">
` +
          `<meta property="og:url" content="${escAttr(url.href)}">
` +
          `<meta property="og:title" content="${escAttr(ogTitle)}">
` +
          `<meta property="og:description" content="${escAttr(msg.slice(0, 160))}">
` +
          `<meta name="twitter:card" content="${ogImage ? "summary_large_image" : "summary"}">
` +
          `<meta name="twitter:title" content="${escAttr(ogTitle)}">
` +
          `<meta name="twitter:description" content="${escAttr(msg.slice(0, 160))}">
`;
        if (ogImage) {
          metaHtml += `<meta property="og:image" content="${escAttr(ogImage)}">
` +
            `<meta property="og:image:secure_url" content="${escAttr(ogImage)}">
` +
            `<meta property="og:image:type" content="image/jpeg">
` +
            `<meta property="og:image:width" content="720">
` +
            `<meta name="twitter:image" content="${escAttr(ogImage)}">
`;
        }

        const origHtml = await assetRes.text();
        const injected = origHtml.replace("</head>", metaHtml + "</head>");
        const headers = new Headers(assetRes.headers);
        headers.set("Content-Type", "text/html; charset=utf-8");
        headers.delete("Content-Length");
        return new Response(injected, { status: 200, headers });
      } catch (_) {
        return assetRes;
      }
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};