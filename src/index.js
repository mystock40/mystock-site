const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS assets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, keywords TEXT, category TEXT NOT NULL, format TEXT NOT NULL, price REAL NOT NULL, preview_type TEXT NOT NULL, file_name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);",
  "INSERT INTO sqlite_sequence (name, seq) SELECT 'assets', 1000 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'assets');",
  "CREATE TABLE IF NOT EXISTS custom_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, service TEXT, details TEXT NOT NULL, extra TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);"
];

const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const MAX = 25 * 1024 * 1024; // KV limit per file
let ready;
const addColumn = db => db.prepare("ALTER TABLE assets ADD COLUMN subcategory TEXT").run()
  .catch(e => { if (!/duplicate column/i.test(e.message)) throw e; });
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
        const { results } = await env.DB.prepare("SELECT id,title,description,keywords,category,format,price,preview_type,subcategory FROM assets ORDER BY id DESC").all();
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

        if (path === "/api/admin/assets" && m === "POST") {
          const f = await req.formData();
          const preview = f.get("preview"), master = f.get("master"), price = Number(f.get("price"));
          if (!f.get("title") || !(price > 0) || !preview?.size || !master?.size) return json({ error: "Fill in title, price and both files" }, 400);
          if (!/^(image\/(jpeg|png|webp)|video\/(mp4|webm))$/.test(preview.type)) return json({ error: "Preview must be JPG, PNG, WebP, MP4 or WebM" }, 400);
          if (preview.size > MAX || master.size > MAX) return json({ error: "Each file must be 25 MB or smaller" }, 400);
          const row = await env.DB.prepare("INSERT INTO assets (title,description,keywords,category,format,price,preview_type,file_name,subcategory) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id")
            .bind(f.get("title"), f.get("description"), f.get("keywords"), f.get("category"), f.get("format"), price, preview.type, master.name, f.get("subcategory")).first();
          try {
            await env.FILES_KV.put("preview:" + row.id, await preview.arrayBuffer(), { metadata: { type: preview.type } });
            await env.FILES_KV.put("master:" + row.id, await master.arrayBuffer());
          } catch (e) {
            await env.DB.prepare("DELETE FROM assets WHERE id=?").bind(row.id).run();
            throw e;
          }
          return json({ id: row.id });
        }

        const hit = /^\/api\/admin\/assets\/(\d+)$/.exec(path);
        if (hit && m === "GET") {
          const a = await env.DB.prepare("SELECT file_name FROM assets WHERE id=?").bind(hit[1]).first();
          const body = a && await env.FILES_KV.get("master:" + hit[1], "stream");
          if (!body) return json({ error: "Not found" }, 404);
          return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.file_name)}` } });
        }
        if (hit && m === "PATCH") {
          const b = await req.json();
          await env.DB.prepare("UPDATE assets SET category=?, subcategory=? WHERE id=?").bind(b.category === "vid" ? "vid" : "vec", String(b.subcategory || ""), hit[1]).run();
          return json({ ok: true });
        }
        if (hit && m === "DELETE") {
          await env.DB.prepare("DELETE FROM assets WHERE id=?").bind(hit[1]).run();
          await env.FILES_KV.delete("preview:" + hit[1]);
          await env.FILES_KV.delete("master:" + hit[1]);
          return json({ ok: true });
        }
      }

      if (path === "/sitemap.xml") {
        const { results } = await env.DB.prepare("SELECT id FROM assets").all();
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
