const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS assets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, keywords TEXT, category TEXT NOT NULL, format TEXT NOT NULL, price REAL NOT NULL, preview_type TEXT NOT NULL, file_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);",
  "INSERT INTO sqlite_sequence (name, seq) SELECT 'assets', 1000 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'assets');",
  "CREATE TABLE IF NOT EXISTS custom_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, service TEXT, details TEXT NOT NULL, extra TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);"
];

const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const MAX = 25 * 1024 * 1024; // KV limit per file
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

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname, m = req.method;
    try {
      if (path.startsWith("/api/") || path === "/sitemap.xml" || path.startsWith("/media/")) await setup(env.DB);

      if (path === "/api/assets" && m === "GET") {
        const { results } = await env.DB.prepare("SELECT id,title,description,keywords,category,format,price,preview_type,subcategory,resolution,duration,created_at FROM assets WHERE status='published' ORDER BY id DESC").all();
        return json(results);
      }

      // Public previews only. Master files are never served here.
      if (path.startsWith("/media/") && m === "GET") {
        const { value, metadata } = await env.FILES_KV.getWithMetadata("preview:" + Number(path.slice(7)), "arrayBuffer");
        if (!value) return new Response("Not found", { status: 404 });
        const headers = { "Content-Type": metadata.type, "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
        const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("Range") || "");
        if (!r) return new Response(value, { headers });
        const start = +r[1], end = Math.min(r[2] ? +r[2] : value.byteLength - 1, value.byteLength - 1);
        if (start > end) return new Response(null, { status: 416 });
        headers["Content-Range"] = `bytes ${start}-${end}/${value.byteLength}`;
        return new Response(value.slice(start, end + 1), { status: 206, headers });
      }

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

        // POST /assets creates a draft, POST /assets/:id updates it
        const save = /^\/api\/admin\/assets(?:\/(\d+))?$/.exec(path);
        if (save && m === "POST") {
          const f = await req.formData();
          const preview = f.get("preview")?.size ? f.get("preview") : null;
          const master = f.get("master")?.size ? f.get("master") : null;
          if (preview && !/^(image\/(jpeg|png|webp)|video\/(mp4|webm))$/.test(preview.type)) return json({ error: "Preview must be JPG, PNG, WebP, MP4 or WebM" }, 400);
          if (preview?.size > MAX || master?.size > MAX) return json({ error: "Each file must be 25 MB or smaller" }, 400);

          let id = save[1], a;
          if (id) {
            a = await env.DB.prepare("SELECT * FROM assets WHERE id=?").bind(id).first();
            if (!a) return json({ error: "Not found" }, 404);
          } else {
            if (!preview && !master) return json({ error: "Choose a file" }, 400);
            a = { title: "", description: "", keywords: "", category: "vec", subcategory: "", format: "", price: 0, preview_type: "", file_name: "", resolution: "", duration: "", status: "draft" };
          }
          for (const k of ["title", "description", "keywords", "category", "subcategory", "format", "price", "resolution", "duration", "status"]) {
            if (f.has(k)) a[k] = f.get(k);
          }
          a.price = Number(a.price) || 0;
          a.status = a.status === "published" ? "published" : "draft";
          if (preview) a.preview_type = preview.type;
          if (master) a.file_name = master.name;
          if (a.status === "published" && !(a.title && a.format && a.price > 0 && a.preview_type && a.file_name)) {
            return json({ error: "To publish, add title, file format, price, preview and master file" }, 400);
          }
          const cols = ["title", "description", "keywords", "category", "subcategory", "format", "price", "preview_type", "file_name", "resolution", "duration", "status"];
          const vals = cols.map(k => a[k] ?? "");
          if (!id) {
            id = (await env.DB.prepare(`INSERT INTO assets (${cols}) VALUES (${cols.map(() => "?")}) RETURNING id`).bind(...vals).first()).id;
          }
          if (preview) await env.FILES_KV.put("preview:" + id, await preview.arrayBuffer(), { metadata: { type: preview.type } });
          if (master) await env.FILES_KV.put("master:" + id, await master.arrayBuffer());
          if (save[1]) await env.DB.prepare(`UPDATE assets SET ${cols.map(c => c + "=?")} WHERE id=?`).bind(...vals, id).run();
          return json({ id: Number(id) });
        }

        const hit = /^\/api\/admin\/assets\/(\d+)$/.exec(path);
        if (hit && m === "GET") {
          const a = await env.DB.prepare("SELECT file_name FROM assets WHERE id=?").bind(hit[1]).first();
          const body = a && await env.FILES_KV.get("master:" + hit[1], "stream");
          if (!body) return json({ error: "Not found" }, 404);
          return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.file_name)}` } });
        }
        if (hit && m === "DELETE") {
          await env.DB.prepare("DELETE FROM assets WHERE id=?").bind(hit[1]).run();
          await env.FILES_KV.delete("preview:" + hit[1]);
          await env.FILES_KV.delete("master:" + hit[1]);
          return json({ ok: true });
        }
      }

      if (path === "/sitemap.xml") {
        const { results } = await env.DB.prepare("SELECT id FROM assets WHERE status='published'").all();
        const urls = ["/", ...results.map(a => "/?asset=" + a.id)].map(p => `<url><loc>${url.origin}${p}</loc></url>`).join("");
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, { headers: { "Content-Type": "application/xml" } });
      }

      return path.startsWith("/api/") ? json({ error: "Not found" }, 404) : env.ASSETS.fetch(req);
    } catch (e) {
      console.error(e);
      return json({ error: "Server error" }, 500);
    }
  }
};
