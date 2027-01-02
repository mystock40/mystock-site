const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS assets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, keywords TEXT, category TEXT NOT NULL, format TEXT NOT NULL, price REAL NOT NULL, preview_type TEXT NOT NULL, file_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);",
  "INSERT INTO sqlite_sequence (name, seq) SELECT 'assets', 1000 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'assets');",
  "CREATE TABLE IF NOT EXISTS custom_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, service TEXT, details TEXT NOT NULL, extra TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);",
  "CREATE TABLE IF NOT EXISTS downloads (tx_id TEXT PRIMARY KEY, asset_id INTEGER, count INTEGER);"
];

const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const MAX = 100 * 1024 * 1024;
let ready;
const addColumn = async db => {
  for (const c of ["subcategory TEXT", "status TEXT DEFAULT 'published'", "resolution TEXT", "duration TEXT"]) {
    await db.prepare("ALTER TABLE assets ADD COLUMN " + c).run()
      .catch(e => { if (!/duplicate column/i.test(e.message)) throw e; });
  }
};
const setup = db => ready ||= db.batch(SCHEMA.map(q => db.prepare(q))).then(() => addColumn(db)).catch(e => { ready = null; throw e; });

async function isAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const hash = s => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const sent = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  return crypto.subtle.timingSafeEqual(await hash(sent), await hash(env.ADMIN_PASSWORD));
}

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");

// /p/1001: the normal site, plus this product's title and watermarked picture for social sharing
async function productPage(req, env, url, id) {
  await setup(env.DB);
  const a = await env.DB.prepare("SELECT title,description,preview_type FROM assets WHERE id=? AND status='published'").bind(id).first();
  if (!a) return Response.redirect(url.origin + "/", 302);
  const video = a.preview_type.startsWith("video");
  const image = url.origin + (video ? "/poster/" : "/media/") + id, link = url.origin + "/p/" + id;
  const desc = a.description || "Royalty-free digital asset on UseMyStock.";
  const tags = [["og:type", "product"], ["og:site_name", "UseMyStock"], ["og:title", a.title], ["og:description", desc], ["og:url", link], ["og:image", image], ["twitter:card", "summary_large_image"]]
    .map(([k, v]) => `<meta property="${k}" content="${esc(v)}">`).join("") + `<link rel="canonical" href="${esc(link)}">`;
  return new HTMLRewriter()
    .on('link[rel="canonical"], meta[name="description"]', { element: e => e.remove() })
    .on("title", { element: e => e.setInnerContent(a.title + " | UseMyStock") })
    .on("head", { element: e => e.append(tags + `<meta name="description" content="${esc(desc)}">`, { html: true }) })
    .transform(await env.ASSETS.fetch(new Request(url.origin + "/")));
}

// Sandbox test mode. For live payments change both lines and use a live API key and token
const PADDLE_API = "https://sandbox-api.paddle.com";
const SANDBOX = true;
const LIMIT = 10;

const paddle = (env, path, init = {}) => fetch(PADDLE_API + path, { ...init, headers: { Authorization: "Bearer " + env.PADDLE_API_KEY, "Content-Type": "application/json" } });

// The price always comes from the database, so a buyer can't change it
async function createCheckout(req, env) {
  // Sandbox cards are public, so only the owner may test. Otherwise anyone could take files for free
  if (SANDBOX && (!env.ADMIN_PASSWORD || req.headers.get("X-Test-Key") !== env.ADMIN_PASSWORD)) return json({ error: "closed" }, 403);
  if (!env.PADDLE_API_KEY) return json({ error: "PADDLE_API_KEY is not set" }, 500);
  const { asset_id } = await req.json();
  const a = await env.DB.prepare("SELECT id,title,price FROM assets WHERE id=? AND status='published'").bind(Number(asset_id)).first();
  if (!a) return json({ error: "Asset not found" }, 404);
  const name = (a.title || "Asset " + a.id).slice(0, 150), custom = { asset_id: String(a.id) };
  const res = await paddle(env, "/transactions", { method: "POST", body: JSON.stringify({
    items: [{ quantity: 1, price: { description: name, name, billing_cycle: null, tax_mode: "account_setting", custom_data: custom,
      unit_price: { amount: String(Math.round(a.price * 100)), currency_code: "USD" }, quantity: { minimum: 1, maximum: 1 },
      product: { name, tax_category: "standard" } } }],
    custom_data: custom
  }) });
  const body = await res.json();
  if (!res.ok) { console.error(JSON.stringify(body)); return json({ error: "Paddle: " + (body.error?.detail || res.status) }, 502); }
  await env.DB.prepare("INSERT INTO downloads (tx_id,asset_id,count) VALUES (?,?,0)").bind(body.data.id, a.id).run();
  return json({ transaction_id: body.data.id });
}

async function download(req, env, url) {
  const tx = url.searchParams.get("tx") || "", id = Number(url.searchParams.get("asset"));
  if (!/^txn_[a-z0-9]+$/.test(tx) || !id) return json({ error: "Invalid download link" }, 400);
  // Only checkouts created by this site, for this exact file
  const row = await env.DB.prepare("SELECT count FROM downloads WHERE tx_id=? AND asset_id=?").bind(tx, id).first();
  if (!row) return json({ error: "Purchase not found" }, 404);
  const res = await paddle(env, "/transactions/" + encodeURIComponent(tx));
  if (!res.ok) return json({ error: "Could not verify the payment. Please try again." }, 502);
  const { data } = await res.json();
  // "billed" is not accepted: a billed transaction has not been paid yet
  if (data.status !== "completed" && data.status !== "paid") return json({ error: "Payment not completed yet" }, 409);
  const item = data.items?.[0];
  if (String(data.custom_data?.asset_id) !== String(id) || String(item?.price?.custom_data?.asset_id) !== String(id)) return json({ error: "This payment is for another file" }, 403);
  if (row.count >= LIMIT) return json({ error: "Download limit reached. Please contact support." }, 429);
  if (url.searchParams.has("check")) return json({ ready: true, left: LIMIT - row.count });

  const a = await env.DB.prepare("SELECT file_name FROM assets WHERE id=?").bind(id).first();
  const file = a && ((await env.R2_BUCKET.get("master:" + id))?.body || await env.FILES_KV?.get("master:" + id, "stream"));
  if (!file) return json({ error: "File not found. Please contact support." }, 404);
  const used = await env.DB.prepare("UPDATE downloads SET count=count+1 WHERE tx_id=? AND count<? RETURNING count").bind(tx, LIMIT).first();
  if (!used) return json({ error: "Download limit reached. Please contact support." }, 429);
  return new Response(file, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.file_name)}` } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname, m = req.method;
    try {
      const shared = /^\/p\/(\d+)$/.exec(path);
      if (shared) return await productPage(req, env, url, shared[1]);

      // Still picture of a video preview, used when a link is shared
      if (path.startsWith("/poster/")) {
        const file = await env.R2_BUCKET.get("poster:" + Number(path.slice(8)));
        return file ? new Response(file.body, { headers: { "Content-Type": "image/jpeg" } }) : new Response("Not found", { status: 404 });
      }
      if (path.startsWith("/api/") || path === "/sitemap.xml" || path.startsWith("/media/")) await setup(env.DB);

      if (path === "/api/assets" && m === "GET") {
        const { results } = await env.DB.prepare("SELECT id,title,description,keywords,category,format,price,preview_type,subcategory,resolution,duration,created_at FROM assets WHERE status='published' ORDER BY id DESC").all();
        return json(results);
      }

      // Public previews only. Master files are never served here.
      if (path.startsWith("/media/") && (m === "GET" || m === "HEAD")) {
        const key = "preview:" + Number(path.slice(7));
        let size, type, old;
        const head = await env.R2_BUCKET.head(key);
        if (head) { size = head.size; type = head.httpMetadata?.contentType; }
        else {
          const kv = await env.FILES_KV?.getWithMetadata(key, "arrayBuffer");
          if (!kv?.value) return new Response("Not found", { status: 404 });
          old = kv.value; size = old.byteLength; type = kv.metadata?.type;
        }
        const headers = { "Content-Type": type || "application/octet-stream", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
        let start = 0, end = size - 1, status = 200;
        const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("Range") || "");
        if (r) {
          start = +r[1]; end = Math.min(r[2] ? +r[2] : end, end); status = 206;
          if (start > end) return new Response(null, { status: 416 });
          headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        }
        const body = old ? old.slice(start, end + 1)
          : (await env.R2_BUCKET.get(key, r ? { range: { offset: start, length: end - start + 1 } } : undefined)).body;
        return new Response(body, { status, headers });
      }

      if (path === "/api/checkout" && m === "POST") return await createCheckout(req, env);
      if (path === "/api/download" && m === "GET") return await download(req, env, url);

      if (path === "/api/orders" && m === "POST") {
        const b = await req.json();
        const t = (v, n = 200) => String(v || "").trim().slice(0, n);
        if (!t(b.name) || !t(b.email).includes("@") || !t(b.details)) return json({ error: "Name, email and details are required" }, 400);
        await env.DB.prepare("INSERT INTO custom_orders (name,email,service,details,extra) VALUES (?,?,?,?,?)")
          .bind(t(b.name), t(b.email), t(b.service), t(b.details, 4000), t(b.extra, 600)).run();
        return json({ ok: true });
      }

      if (path.startsWith("/api/admin/")) {
        if (!(await isAdmin(req, env))) return json({ error: "Wrong password, or ADMIN_PASSWORD is not set" }, 401);

        if (path === "/api/admin/orders") {
          return json((await env.DB.prepare("SELECT * FROM custom_orders ORDER BY id DESC LIMIT 200").all()).results);
        }

        if (path === "/api/admin/assets" && m === "GET") {
          return json((await env.DB.prepare("SELECT * FROM assets ORDER BY id DESC").all()).results);
        }

        const up = /^\/api\/admin\/assets\/(\d+)\/master$/.exec(path);
        if (up && m === "PUT") {
          const length = Number(req.headers.get("Content-Length"));
          if (!length) return json({ error: "Empty file" }, 400);
          if (length > MAX) return json({ error: "File must be 100 MB or smaller" }, 400);
          const name = decodeURIComponent(req.headers.get("X-File-Name") || "file");
          if (!await env.DB.prepare("SELECT id FROM assets WHERE id=?").bind(up[1]).first()) return json({ error: "Not found" }, 404);
          await env.R2_BUCKET.put("master:" + up[1], req.body);
          await env.DB.prepare("UPDATE assets SET file_name=? WHERE id=?").bind(name, up[1]).run();
          return json({ ok: true });
        }

        // POST /assets creates a draft, POST /assets/:id updates it
        const save = /^\/api\/admin\/assets(?:\/(\d+))?$/.exec(path);
        if (save && m === "POST") {
          const f = await req.formData();
          const preview = f.get("preview")?.size ? f.get("preview") : null;
                    if (preview && !/^(image\/(jpeg|png|webp)|video\/(mp4|webm))$/.test(preview.type)) return json({ error: "Preview must be JPG, PNG, WebP, MP4 or WebM" }, 400);
          if (preview?.size > MAX) return json({ error: "Preview must be 100 MB or smaller" }, 400);

          let id = save[1], a;
          if (id) {
            a = await env.DB.prepare("SELECT * FROM assets WHERE id=?").bind(id).first();
            if (!a) return json({ error: "Not found" }, 404);
          } else {
            if (!preview && !f.get("title")) return json({ error: "Choose a file" }, 400);
            a = { title: "", description: "", keywords: "", category: "vec", subcategory: "", format: "", price: 0, preview_type: "", file_name: "", resolution: "", duration: "", status: "draft" };
          }
          for (const k of ["title", "description", "keywords", "category", "subcategory", "format", "price", "resolution", "duration", "status"]) {
            if (f.has(k)) a[k] = f.get(k);
          }
          a.price = Number(a.price) || 0;
          a.status = a.status === "published" ? "published" : "draft";
          if (preview) a.preview_type = preview.type;
          if (a.status === "published" && !(a.title && a.format && a.price > 0 && a.preview_type && a.file_name)) {
            return json({ error: "To publish, add title, file format, price, preview and master file" }, 400);
          }
          const cols = ["title", "description", "keywords", "category", "subcategory", "format", "price", "preview_type", "file_name", "resolution", "duration", "status"];
          const vals = cols.map(k => a[k] ?? "");
          if (!id) {
            id = (await env.DB.prepare(`INSERT INTO assets (${cols}) VALUES (${cols.map(() => "?")}) RETURNING id`).bind(...vals).first()).id;
          }
          if (preview) await env.R2_BUCKET.put("preview:" + id, preview, { httpMetadata: { contentType: preview.type } });
          const poster = f.get("poster");
          if (poster?.size) await env.R2_BUCKET.put("poster:" + id, poster);
          if (save[1]) await env.DB.prepare(`UPDATE assets SET ${cols.map(c => c + "=?")} WHERE id=?`).bind(...vals, id).run();
          return json({ id: Number(id) });
        }

        const hit = /^\/api\/admin\/assets\/(\d+)$/.exec(path);
        if (hit && m === "GET") {
          const a = await env.DB.prepare("SELECT file_name FROM assets WHERE id=?").bind(hit[1]).first();
          const body = a && ((await env.R2_BUCKET.get("master:" + hit[1]))?.body || await env.FILES_KV?.get("master:" + hit[1], "stream"));
          if (!body) return json({ error: "Not found" }, 404);
          return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.file_name)}` } });
        }
        if (hit && m === "DELETE") {
          await env.DB.prepare("DELETE FROM assets WHERE id=?").bind(hit[1]).run();
          const keys = ["preview:" + hit[1], "master:" + hit[1], "poster:" + hit[1]];
          await env.R2_BUCKET.delete(keys);
          for (const k of keys) await env.FILES_KV?.delete(k);
          return json({ ok: true });
        }
      }

      if (path === "/sitemap.xml") {
        const { results } = await env.DB.prepare("SELECT id FROM assets WHERE status='published'").all();
        const urls = ["/", ...results.map(a => "/p/" + a.id)].map(p => `<url><loc>${url.origin}${p}</loc></url>`).join("");
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, { headers: { "Content-Type": "application/xml" } });
      }

      return path.startsWith("/api/") ? json({ error: "Not found" }, 404) : env.ASSETS.fetch(req);
    } catch (e) {
      console.error(e);
      return json({ error: "Server error" }, 500);
    }
  }
};
