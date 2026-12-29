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
      .replace("/video/upload/", "/video/upload/so_0,w_640,q_auto:eco,f_jpg/")
      .replace(/\.(mp4|mov|webm|mkv|avi|m4v)(\?.*)?$/i, ".jpg");
  }
  if (mediaUrl.includes("res.cloudinary.com/") && mediaUrl.includes("/image/upload/")) {
    return mediaUrl.replace("/image/upload/", "/image/upload/w_640,q_auto:eco,f_jpg/");
  }
  if (mediaType === "video" || /\.(mp4|mov|webm|mkv|avi|m4v)(\?.*)?$/i.test(mediaUrl)) {
    return "";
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

        const shareUrl = `${url.origin}/?card=${id}`;
        return jsonRes({ ok: true, id, url: shareUrl, hasMedia: !!(mediaData || mediaUrl) });
      } catch (err) {
        return jsonRes({ ok: false, error: err && err.message ? err.message : "Save failed" }, 500);
      }
    }

    // Serve D1-stored photo thumbnail as a real image/jpeg for WhatsApp og:image fallback
    const posterMatch = path.match(/^\/api\/poster\/([a-zA-Z0-9_-]{4,24})$/);
    if (posterMatch && request.method === "GET") {
      try {
        if (!env.DB) return new Response("DB missing", { status: 500 });
        const pid = posterMatch[1];
        const row = await env.DB.prepare("SELECT media_data FROM cards WHERE id = ?").bind(pid).first();
        if (!row || !row.media_data || !row.media_data.startsWith("data:image/")) {
          return new Response("Not found", { status: 404 });
        }
        const m = row.media_data.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
        if (!m) return new Response("Invalid image", { status: 404 });
        const bin = atob(m[2]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": m[1],
            "Cache-Control": "public, max-age=86400",
            ...CORS_HEADERS,
          },
        });
      } catch (_) {
        return new Response("Error", { status: 500 });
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
          "SELECT id, card_json, media_url, (media_data IS NOT NULL) AS has_media_data FROM cards WHERE id = ?"
        ).bind(cardId).first();
        if (!row) return assetRes;

        let card = {};
        try { card = JSON.parse(row.card_json); } catch (_) {}
        const toName = (card.to || "").trim();
        const fromName = (card.from || "").trim();
        const ogTitle = toName ? `For ${toName}${fromName ? " — From " + fromName : ""}` : "Special Greeting Card";
        const customCoverUrl = (card.sharedCoverUrl && typeof card.sharedCoverUrl === "string" && card.sharedCoverUrl.startsWith("https://")) ? card.sharedCoverUrl : "";
        const d1PosterUrl = row.has_media_data ? `${url.origin}/api/poster/${row.id}` : "";
        const ogImage = customCoverUrl || makePosterUrl(row.media_url, card.mediaType) || d1PosterUrl;

        let metaHtml = `<meta property="og:type" content="website">\n` +
          `<meta property="og:site_name" content="LeadNova Studio">\n` +
          `<meta property="og:url" content="${escAttr(url.href)}">\n` +
          `<meta property="og:title" content="${escAttr(ogTitle)}">\n` +
          `<meta property="og:description" content="Tap to open">\n` +
          `<meta name="twitter:card" content="${ogImage ? "summary_large_image" : "summary"}">\n` +
          `<meta name="twitter:title" content="${escAttr(ogTitle)}">\n`;
        if (ogImage) {
          metaHtml += `<meta property="og:image" content="${escAttr(ogImage)}">\n` +
            `<meta property="og:image:secure_url" content="${escAttr(ogImage)}">\n` +
            `<meta property="og:image:type" content="image/jpeg">\n` +
            `<meta name="twitter:image" content="${escAttr(ogImage)}">\n`;
        }

        // Fast tiny HTML response for WhatsApp / social link-preview crawlers
        const ua = (request.headers.get("User-Agent") || "").toLowerCase();
        if (ua.includes("whatsapp") || ua.includes("facebookexternalhit") || ua.includes("twitterbot") || ua.includes("telegrambot")) {
          const botHtml = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escAttr(ogTitle)}</title>${metaHtml}</head><body></body></html>`;
          return new Response(botHtml, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "public, max-age=300",
            },
          });
        }

        const origHtml = await assetRes.text();
        if (ogImage) metaHtml += `<link rel="preload" as="image" href="${escAttr(ogImage)}">\n`;
        // Tags go at the top so WhatsApp finds the poster without reading the whole page
        let injected = origHtml.replace("<head>", () => "<head>" + metaHtml);
        // Put the first frame and names in the page itself, so they show at once
        const put = (find, value) => { injected = injected.replace(find, () => value); };
        if (ogImage) {
          put('<img id="curtainPoster" alt="">', `<img id="curtainPoster" alt="" src="${escAttr(ogImage)}" style="display:block">`);
          put('<div id="cardOpenCurtain">', '<div id="cardOpenCurtain" class="has-poster">');
        } else if (card.mediaType === "video" && row.media_url && row.media_url.startsWith("https://")) {
          put('<video id="curtainVidPoster" muted playsinline webkit-playsinline preload="metadata"></video>', `<video id="curtainVidPoster" muted playsinline webkit-playsinline preload="metadata" src="${escAttr(row.media_url)}#t=0.001" style="display:block"></video>`);
          put('<div id="cardOpenCurtain">', '<div id="cardOpenCurtain" class="has-poster">');
        }
        put('id="curtainTitle"></div>', `id="curtainTitle">${escAttr(toName ? "For " + toName : "Special Card for You")}</div>`);
        put('id="curtainFrom"></div>', `id="curtainFrom">${escAttr(fromName ? "From " + fromName : "")}</div>`);
        put('<span id="curtainBtnText">Tap to Open</span>', `<span id="curtainBtnText">${card.mediaType === "video" ? "Tap to Play Video" : "Tap to Open"}</span>`);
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