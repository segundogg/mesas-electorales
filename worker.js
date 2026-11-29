// Cloudflare Worker: consulta de mesa y local electoral en la sede del INE.
//
// GET /municipios?prov=28                      -> { municipios: [[codigo, nombre], ...] }
// GET /mesa?prov=28&mun=079&via=EMBAJADORES&num=113&ape=G&cp=28045[&fila=0]
//   -> { tipo: "mesa", mesa: "02-059-U", local, direccion, via, desde, hasta, cp }
//   -> { tipo: "varias", opciones: [{ fila, via, entidad, distrito, seccion }, ...] }   (si hay varias calles)
//   -> { tipo: "nada" }  /  { error }
//
// Solo hace lo mismo que una persona en el formulario público del INE (sin datos personales:
// calle, número e inicial del apellido). Guarda en caché cada respuesta 6 horas para no cargar al INE.

const INE = "https://sede.ine.gob.es/ce-mesas/";
const ALLOWED_ORIGINS = ["https://segundogg.github.io"]; // añade aquí otros dominios si hace falta
const CACHE_SECONDS = 6 * 3600;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const json = (obj, status = 200, cacheable = false) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": cacheable ? `public, max-age=${CACHE_SECONDS}` : "no-store",
        },
      });

    // Caché compartida por consulta idéntica
    const cache = caches.default;
    const cacheKey = new Request(url.origin + url.pathname + "?" + [...url.searchParams].sort().map(([k, v]) => k + "=" + v.toUpperCase()).join("&"));
    const hit = await cache.match(cacheKey);
    if (hit) { const r = new Response(hit.body, hit); Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v)); return r; }

    try {
      let body;
      if (url.pathname.endsWith("/municipios")) {
        const prov = clean(url.searchParams.get("prov"), /^\d{2}$/);
        if (!prov) return json({ error: "Provincia no válida" }, 400);
        body = await municipios(prov);
      } else if (url.pathname.endsWith("/mesa")) {
        const q = {
          prov: clean(url.searchParams.get("prov"), /^\d{2}$/),
          mun: clean(url.searchParams.get("mun"), /^\d{3}$/),
          via: norm(url.searchParams.get("via")).slice(0, 60),
          num: clean(url.searchParams.get("num"), /^\d{1,5}$/) || "",
          ape: norm(url.searchParams.get("ape")).replace(/[^A-ZÑ]/g, "").slice(0, 1),
          cp: clean(url.searchParams.get("cp"), /^\d{5}$/) || "",
          fila: Number(url.searchParams.get("fila") || 0) | 0,
          filaDada: url.searchParams.has("fila"),
        };
        if (!q.prov || !q.mun || !q.ape || !q.via) return json({ error: "Faltan datos: provincia, municipio, calle e inicial" }, 400);
        body = await consultar(q);
      } else {
        return json({ ok: true, uso: "/mesa?prov=28&mun=079&via=EMBAJADORES&num=113&ape=G" });
      }
      const res = json(body, 200, !body.error);
      if (!body.error) ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (e) {
      return json({ error: "No se pudo consultar el INE. Prueba en unos minutos.", detalle: String(e && e.message || e) }, 502);
    }
  },
};

// ---------- utilidades ----------
const clean = (v, re) => (v && re.test(v.trim()) ? v.trim() : null);
function norm(s) {
  // Mayúsculas sin acentos (conserva Ñ), como pide el INE
  return (s || "").trim().toUpperCase().normalize("NFC").replace(/Ñ/g, "#")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/#/g, "Ñ")
    .replace(/^(CALLE|C\/|AVENIDA|AVDA\.?|PASEO|Pº|PLAZA|PZA\.?|GLORIETA|RONDA|CAMINO|TRAVESIA)\s+/, "")
    .replace(/^(DE LOS|DE LAS|DEL|DE LA|DE|LA|EL|LOS|LAS)\s+/, "")
    .replace(/\s+/g, " ");
}
const decode = s => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).trim();
const text = s => decode(s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));

// Sesión con el INE: guarda cookies y el ViewState de Jakarta Faces entre peticiones
class Sesion {
  constructor() { this.cookies = new Map(); this.vs = null; }
  absorb(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
    for (const c of list) { const [kv] = c.split(";"); const i = kv.indexOf("="); this.cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); }
  }
  headers(extra = {}) {
    return { "User-Agent": "Mozilla/5.0 (consulta-mesas)", "Accept-Language": "es-ES,es;q=0.9",
      Cookie: [...this.cookies].map(([k, v]) => k + "=" + v).join("; "), ...extra };
  }
  async get(path) {
    const res = await fetch(INE + path, { headers: this.headers(), redirect: "follow" });
    this.absorb(res); const t = await res.text();
    const m = t.match(/name="jakarta\.faces\.ViewState"[^>]*value="([^"]+)"/); if (m) this.vs = decode(m[1]);
    return t;
  }
  async ajax(params) {
    const res = await fetch(INE + "presentacion", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "Faces-Request": "partial/ajax",
        Origin: "https://sede.ine.gob.es", Referer: INE + "presentacion" }),
      body: new URLSearchParams({ ...params, "jakarta.faces.ViewState": this.vs, "jakarta.faces.partial.ajax": "true" }),
    });
    this.absorb(res); const t = await res.text();
    const m = t.match(/ViewState:0"><!\[CDATA\[([^\]]+)\]\]>/); if (m) this.vs = m[1];
    return t;
  }
}

async function cambiarProvincia(s, prov) {
  return s.ajax({ formulario: "formulario", "formulario:cpro": prov,
    "jakarta.faces.source": "formulario:cpro", "jakarta.faces.partial.event": "change",
    "jakarta.faces.partial.execute": "formulario:cpro", "jakarta.faces.partial.render": "formulario:cmun",
    "jakarta.faces.behavior.event": "change" });
}

async function municipios(prov) {
  const s = new Sesion(); await s.get("presentacion");
  const r = await cambiarProvincia(s, prov);
  const list = [...r.matchAll(/<option value="(\d{3})"[^>]*>([^<]*)<\/option>/g)].map(m => [m[1], decode(m[2])]);
  if (!list.length) throw new Error("sin municipios");
  return { municipios: list };
}

async function consultar(q) {
  const s = new Sesion();
  const page = await s.get("presentacion");
  // Los ids j_idtNN pueden cambiar: se leen de la página
  const idNum = (page.match(/name="(formulario:j_idt\d+)"[^>]*title="Número de Via"/) || page.match(/title="Número de Via"[^>]*name="(formulario:j_idt\d+)"/) || [])[1];
  const idCal = (page.match(/name="(formulario:j_idt\d+)"[^>]*title="Calificador/) || page.match(/title="Calificador[^"]*"[^>]*name="(formulario:j_idt\d+)"/) || [])[1];
  const idBuscar = (page.match(/name="(formulario:j_idt\d+)"[^>]*onclick="mojarra\.ab\(this,event,'action','@form','@form'\)/) || [])[1];
  if (!idNum || !idBuscar || !s.vs) throw new Error("formulario del INE cambiado");

  await cambiarProvincia(s, q.prov);
  const campos = { formulario: "formulario", "formulario:cpro": q.prov, "formulario:cmun": q.mun, "formulario:via": q.via,
    [idNum]: q.num, "formulario:ape1": q.ape, "formulario:cpostal": q.cp, "formulario:colectiva": "", "formulario:singular": "",
    "formulario:nucleo": "", "formulario:pseudo": "", "formulario:dist": "", "formulario:secc": "" };
  if (idCal) campos[idCal] = "";

  const r = await s.ajax({ ...campos, "jakarta.faces.source": idBuscar, "jakarta.faces.partial.event": "click",
    "jakarta.faces.partial.execute": idBuscar + " formulario", "jakarta.faces.partial.render": "formulario",
    "jakarta.faces.behavior.event": "action" });
  if (/<redirect /.test(r)) throw new Error("sesión rechazada por el INE");

  const filas = [...r.matchAll(/<tr class="datatable_row">([\s\S]*?)<\/tr>/g)].map((m, i) => {
    const c = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => text(x[1]));
    return { fila: i, via: c[2] || c[3] || "", entidad: c[6] || c[5] || "", distrito: c[7], seccion: c[8],
      link: (m[1].match(/<a id="([^"]+)"/) || [])[1] };
  });
  if (!filas.length) {
    const msg = text((r.match(/class="[^"]*(?:error|mensaje|aviso)[^"]*"[^>]*>([\s\S]*?)<\//i) || [, ""])[1]);
    return { tipo: "nada", mensaje: msg || null };
  }
  if (filas.length > 1 && !q.filaDada) return { tipo: "varias", opciones: filas.map(({ link, ...f }) => f) };
  const elegida = filas.length === 1 ? filas[0] : filas[q.fila];
  if (!elegida || !elegida.link) return { tipo: "nada" };

  const r2 = await s.ajax({ ...campos, "jakarta.faces.source": elegida.link, "jakarta.faces.partial.event": "click",
    "jakarta.faces.partial.execute": elegida.link, "jakarta.faces.partial.render": "formulario",
    "jakarta.faces.behavior.event": "action" });
  const destino = (r2.match(/<redirect url="\/ce-mesas\/([^"]+)"/) || [, "datos-censo"])[1];
  const det = await s.get(destino);

  const mesa = (det.match(/title="(\d{2}-\d{3}-[A-ZÑ])"/) || [, ""])[1];
  const local = text((det.match(/title="Local Electoral"[\s\S]*?<span class="fuente_negrita"[^>]*>([^<]*)<\/span>/) || [, ""])[1]).replace(/\s*\/\s*$/, "");
  const tras = det.slice(det.indexOf("Dirección Local Electoral</span>"));
  const dirPartes = [...tras.matchAll(/<span class="fuente_negrita"[^>]*>([^<]*)<\/span>/g)].slice(0, 2).map(m => decode(m[1]));
  const viaBlock = det.match(/<span title="Vía">Vía<\/span>[\s\S]*?<span class="fuente_negrita"[^>]*>([^<]*)<\/span>[\s\S]*?title="(\d*)"[\s\S]*?title="(\d*)"[\s\S]*?title="(\d*)"/);
  if (!mesa) throw new Error("detalle sin mesa");
  return { tipo: "mesa", mesa, local, direccion: dirPartes.join(", "),
    via: viaBlock ? decode(viaBlock[1]) : elegida.via, desde: viaBlock ? +viaBlock[2] : null, hasta: viaBlock ? +viaBlock[3] : null,
    cp: viaBlock ? viaBlock[4] : "" };
}
